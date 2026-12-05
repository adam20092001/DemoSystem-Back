import { Prisma, RoleName } from '@prisma/client';

/** Motivo siempre obligatorio, mismo criterio que el resto del dominio. */
export interface CancelSupplierPaymentInput {
  /** R7: transacción del llamador (atomicidad con el ajuste/anticipo que origina la anulación). */
  tx?: Prisma.TransactionClient;
  supplierPaymentId: string;
  reason: string;
  requesterRole: RoleName;
  actorUserId: string;
  ipAddress: string | null;
}
