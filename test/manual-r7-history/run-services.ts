/* eslint-disable */
/**
 * PROCEDIMIENTO MANUAL (R7): ejecuta los servicios de R7 (solo lectura) sobre la base HIST ya migrada con historia real.
 * Uso: DATABASE_URL=<hist> npx ts-node --transpile-only test/manual-r7-history/run-services.ts
 */
import { NestFactory } from '@nestjs/core';
import { RoleName } from '@prisma/client';
import { AppModule } from '../../src/app.module';
import { ControlsService } from '../../src/accounting-integrated/controls.service';
import { PayablesService } from '../../src/accounting-integrated/payables.service';
import { ReceivablesService } from '../../src/accounting-integrated/receivables.service';
import { TreasuryService } from '../../src/accounting-integrated/treasury.service';
import { ValuationAdminService } from '../../src/accounting-integrated/valuation-admin.service';
import { ImportCapitalizationService } from '../../src/accounting-integrated/import-capitalization.service';
import { PrismaService } from '../../src/database/prisma.service';

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error'],
  });
  const role = RoleName.ADMIN;
  const prisma = app.get(PrismaService);
  const out: Record<string, unknown> = {};
  const controls: any = await app.get(ControlsService).summary(role);
  out.controls = controls.controls.map(
    (c: any) => `${c.control}:${c.status}:dif=${c.difference}`,
  );
  const rc: any = await app.get(ReceivablesService).reconciliation(role);
  out.receivables = {
    auxiliary: rc.auxiliary,
    ledger: rc.ledger,
    difference: rc.difference,
    mismatchedSales: rc.differences?.length,
  };
  const aging: any = await app
    .get(ReceivablesService)
    .aging({}, role, { id: 'x' });
  out.aging = { total: aging.total, rows: aging.rows.length };
  const payables: any = await app
    .get(PayablesService)
    .ledgerReconciliation(role);
  out.payables = payables.payables ?? payables;
  out.unvalued = (
    await app.get(ValuationAdminService).listUnvalued(role)
  ).length;
  const treasury: any = await app
    .get(TreasuryService)
    .ledgerReconciliation(role);
  out.treasuryRows = treasury.rows.length;
  const op = await prisma.importOperation.findFirst({ select: { id: true } });
  if (op) {
    const prev: any = await app
      .get(ImportCapitalizationService)
      .preview(op.id, role);
    out.importPreview = {
      rows: prev.rows.map((r: any) => ({
        problems: r.problems,
        delta: r.delta,
      })),
      blocked: prev.blockedCount,
    };
  }
  const entries = await prisma.accountingEntry.count();
  out.entriesAfter = entries;
  console.log(JSON.stringify(out, null, 2));
  await app.close();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
