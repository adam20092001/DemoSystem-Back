import { Injectable, NotFoundException } from '@nestjs/common';
import {
  AccountCashFlowCategory,
  AccountStatementSection,
  AccountType,
  Prisma,
  RoleName,
} from '@prisma/client';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AuditAction } from '../audit/audit-action.enum';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../database/prisma.service';
import { accountNormalBalance } from './account-hierarchy.utils';
import { classificationProblems } from './account-classification.utils';
import { AccountingBusinessConflictException } from './accounting-errors';
import {
  assertCanManageAccounting,
  assertCanReadAccounting,
} from './accounting-roles';

interface CatalogAccount {
  code: string;
  name: string;
  type: AccountType;
  normalBalance?: 'DEBIT' | 'CREDIT';
  statementSection?: AccountStatementSection | null;
  cashFlowCategory?: AccountCashFlowCategory | null;
  postable?: boolean;
}

interface CatalogFile {
  version: string;
  source: {
    title: string;
    resolution?: string;
    url?: string;
    retrievedAt?: string;
  };
  accounts: CatalogAccount[];
}

export interface CatalogSummary {
  version: string;
  title: string;
  resolution: string | null;
  url: string | null;
  checksum: string;
  accountCount: number;
  installed: boolean;
}

export interface CatalogPreview {
  version: string;
  checksum: string;
  previewHash: string;
  toCreate: {
    code: string;
    name: string;
    postable: boolean;
    activeOnInstall: boolean;
  }[];
  skipped: number;
  conflicts: {
    code: string;
    catalogName: string;
    existingName: string;
    reason: string;
  }[];
}

const CATALOG_DIR = join(__dirname, 'catalogs');

/**
 * R6 (A3/D1/D4): instalación versionada de un catálogo de plan de cuentas.
 * Nunca descarga ni inventa datos: solo lee archivos revisados de
 * src/accounting/catalogs (ver README) verificando su sha256. Nunca
 * sobrescribe: un código idéntico se omite y uno distinto es un conflicto que
 * no se toca. Agrupadoras ACTIVE (D4: jerarquía utilizable); hojas postables
 * INACTIVE hasta que el contador las habilite. No se instala automáticamente.
 */
@Injectable()
export class ChartCatalogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  async list(role: RoleName): Promise<CatalogSummary[]> {
    assertCanReadAccounting(role);
    const index = this.readIndex();
    const installs = await this.prisma.accountCatalogInstall.findMany({
      select: { version: true },
    });
    const installed = new Set(installs.map((i) => i.version));
    const out: CatalogSummary[] = [];
    for (const entry of index) {
      const { file, checksum } = this.load(entry.version);
      out.push({
        version: file.version,
        title: file.source.title,
        resolution: file.source.resolution ?? null,
        url: file.source.url ?? null,
        checksum,
        accountCount: file.accounts.length,
        installed: installed.has(file.version),
      });
    }
    return out;
  }

  async preview(version: string, role: RoleName): Promise<CatalogPreview> {
    assertCanManageAccounting(role);
    return this.buildPreview(this.prisma, version);
  }

  async install(input: {
    version: string;
    previewHash: string;
    requesterRole: RoleName;
    actorUserId: string;
    ipAddress: string | null;
  }): Promise<{ version: string; createdCount: number; skippedCount: number }> {
    assertCanManageAccounting(input.requesterRole);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('r6_chart_catalog'))`;
      const preview = await this.buildPreview(tx, input.version);
      if (preview.previewHash !== input.previewHash) {
        throw new AccountingBusinessConflictException(
          'El estado del plan de cuentas cambió desde la vista previa; genérela de nuevo.',
          'CATALOG_PREVIEW_STALE',
        );
      }
      const { file } = this.load(input.version);
      const byCode = new Map(file.accounts.map((a) => [a.code, a]));
      const create = new Set(preview.toCreate.map((c) => c.code));
      const hasChild = this.childrenSet(file.accounts);
      const ordered = file.accounts
        .filter((a) => create.has(a.code))
        .sort(
          (a, b) =>
            a.code.length - b.code.length || a.code.localeCompare(b.code),
        );
      for (const acc of ordered) {
        const parentCode = this.parentCode(acc.code, byCode);
        const parent =
          parentCode === null
            ? null
            : await tx.account.findUnique({
                where: { code: parentCode },
                select: { id: true, level: true },
              });
        const postable = acc.postable ?? !hasChild.has(acc.code);
        await tx.account.create({
          data: {
            code: acc.code,
            name: acc.name,
            type: acc.type,
            normalBalance: acc.normalBalance ?? accountNormalBalance(acc.type),
            statementSection: acc.statementSection ?? null,
            cashFlowCategory: acc.cashFlowCategory ?? null,
            parentId: parent?.id ?? null,
            level: parent === null ? 1 : parent.level + 1,
            isPostable: postable,
            status: postable ? 'INACTIVE' : 'ACTIVE',
            origin: 'PCGE_STANDARD',
            catalogVersion: file.version,
          },
        });
      }
      await tx.accountCatalogInstall.create({
        data: {
          version: file.version,
          checksum: preview.checksum,
          createdCount: preview.toCreate.length,
          skippedCount: preview.skipped,
          userId: input.actorUserId,
        },
      });
      await this.auditService.record({
        userId: input.actorUserId,
        module: 'ACCOUNTING',
        action: AuditAction.ACCOUNT_CATALOG_INSTALLED,
        entityType: 'AccountCatalog',
        entityId: null,
        description: `Catálogo ${file.version} instalado`,
        metadata: {
          version: file.version,
          checksum: preview.checksum,
          createdCount: preview.toCreate.length,
          skippedCount: preview.skipped,
        },
        ipAddress: input.ipAddress,
        client: tx,
      });
      return {
        version: file.version,
        createdCount: preview.toCreate.length,
        skippedCount: preview.skipped,
      };
    });
  }

  // ------------------------------------------------------------------
  private async buildPreview(
    client: Prisma.TransactionClient | PrismaService,
    version: string,
  ): Promise<CatalogPreview> {
    const { file, checksum } = this.load(version);
    const existing = await client.account.findMany({
      select: { code: true, name: true, type: true },
    });
    const existingByCode = new Map(existing.map((a) => [a.code, a]));
    const byCode = new Map(file.accounts.map((a) => [a.code, a]));
    const hasChild = this.childrenSet(file.accounts);
    const toCreate: CatalogPreview['toCreate'] = [];
    const conflicts: CatalogPreview['conflicts'] = [];
    let skipped = 0;
    for (const acc of file.accounts) {
      const problems = classificationProblems({
        type: acc.type,
        section: acc.statementSection,
        cashFlowCategory: acc.cashFlowCategory,
      });
      const found = existingByCode.get(acc.code);
      if (found !== undefined) {
        if (found.name === acc.name && found.type === acc.type) {
          skipped += 1;
        } else {
          conflicts.push({
            code: acc.code,
            catalogName: acc.name,
            existingName: found.name,
            reason:
              'El código ya existe con otra denominación o tipo; no se modifica.',
          });
        }
        continue;
      }
      if (problems.length > 0) {
        conflicts.push({
          code: acc.code,
          catalogName: acc.name,
          existingName: '',
          reason: problems[0].message,
        });
        continue;
      }
      const postable = acc.postable ?? !hasChild.has(acc.code);
      toCreate.push({
        code: acc.code,
        name: acc.name,
        postable,
        activeOnInstall: !postable,
      });
    }
    void byCode;
    const previewHash = createHash('sha256')
      .update(JSON.stringify({ checksum, toCreate, skipped, conflicts }))
      .digest('hex');
    return {
      version: file.version,
      checksum,
      previewHash,
      toCreate,
      skipped,
      conflicts,
    };
  }

  private childrenSet(accounts: CatalogAccount[]): Set<string> {
    const codes = new Set(accounts.map((a) => a.code));
    const parents = new Set<string>();
    for (const a of accounts) {
      for (let len = a.code.length - 1; len >= 1; len -= 1) {
        const prefix = a.code.slice(0, len);
        if (codes.has(prefix)) {
          parents.add(prefix);
          break;
        }
      }
    }
    return parents;
  }

  private parentCode(
    code: string,
    byCode: Map<string, CatalogAccount>,
  ): string | null {
    for (let len = code.length - 1; len >= 1; len -= 1) {
      const prefix = code.slice(0, len);
      if (byCode.has(prefix)) {
        return prefix;
      }
    }
    return null;
  }

  private readIndex(): { version: string; file: string; sha256: string }[] {
    const path = join(CATALOG_DIR, 'index.json');
    if (!existsSync(path)) {
      return [];
    }
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as {
      catalogs?: { version: string; file: string; sha256: string }[];
    };
    return parsed.catalogs ?? [];
  }

  private load(version: string): { file: CatalogFile; checksum: string } {
    const entry = this.readIndex().find((c) => c.version === version);
    if (entry === undefined) {
      throw new NotFoundException(
        `El catálogo ${version} no está disponible en este despliegue`,
      );
    }
    const raw = readFileSync(join(CATALOG_DIR, entry.file));
    // Se normalizan los saltos de línea para que el checksum no dependa del autocrlf de Git.
    const checksum = createHash('sha256')
      .update(raw.toString('utf-8').split(String.fromCharCode(13)).join(''))
      .digest('hex');
    if (checksum !== entry.sha256) {
      throw new AccountingBusinessConflictException(
        'El archivo del catálogo no coincide con su checksum registrado.',
        'CATALOG_CHECKSUM_MISMATCH',
      );
    }
    return { file: JSON.parse(raw.toString('utf-8')) as CatalogFile, checksum };
  }
}
