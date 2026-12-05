import { Module } from '@nestjs/common';
import { AccountingModule } from '../accounting/accounting.module';
import { InventoryModule } from '../inventory/inventory.module';
import { InventoryValuationModule } from '../inventory-valuation/inventory-valuation.module';
import { PaymentsModule } from '../payments/payments.module';
import { SupplierPaymentsModule } from '../supplier-payments/supplier-payments.module';
import { ControlsService } from './controls.service';
import { FixedAssetsService } from './fixed-assets.service';
import { FxService } from './fx.service';
import { ImportCapitalizationController } from './import-capitalization.controller';
import { ImportCapitalizationService } from './import-capitalization.service';
import { PayablesController } from './payables.controller';
import { PayablesService } from './payables.service';
import { PurchaseReturnsController } from './purchase-returns.controller';
import { PurchaseReturnsService } from './purchase-returns.service';
import { ReceivablesController } from './receivables.controller';
import { ReceivablesService } from './receivables.service';
import {
  ControlsController,
  FixedAssetsController,
  FxController,
} from './reports.controller';
import { TreasuryController } from './treasury.controller';
import { TreasuryService } from './treasury.service';
import { ValuationAdminController } from './valuation-admin.controller';
import { ValuationAdminService } from './valuation-admin.service';

/**
 * R7 (Nivel 2): contabilidad integrada. Reúne los servicios y controladores nuevos; reutiliza los
 * motores existentes (AccountingEngine, StockMovementEngine, InventoryValuationEngine,
 * PaymentEngine, SupplierPaymentsService) sin crear escritores paralelos.
 */
@Module({
  imports: [
    AccountingModule,
    InventoryModule,
    InventoryValuationModule,
    PaymentsModule,
    SupplierPaymentsModule,
  ],
  controllers: [
    ValuationAdminController,
    ImportCapitalizationController,
    TreasuryController,
    ReceivablesController,
    PayablesController,
    PurchaseReturnsController,
    FxController,
    FixedAssetsController,
    ControlsController,
  ],
  providers: [
    ValuationAdminService,
    ImportCapitalizationService,
    TreasuryService,
    ReceivablesService,
    PayablesService,
    PurchaseReturnsService,
    FxService,
    FixedAssetsService,
    ControlsService,
  ],
})
export class AccountingIntegratedModule {}
