import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AccountingModule } from './accounting/accounting.module';
import { AccountingIntegratedModule } from './accounting-integrated/accounting-integrated.module';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { CategoriesModule } from './categories/categories.module';
import { validateEnv } from './config/env.validation';
import { ConfigurationModule } from './configuration/configuration.module';
import { CustomersModule } from './customers/customers.module';
import { DatabaseModule } from './database/database.module';
import { ElectronicInvoicingModule } from './electronic-invoicing/electronic-invoicing.module';
import { HealthModule } from './health/health.module';
import { ImportOperationsModule } from './import-operations/import-operations.module';
import { InventoryModule } from './inventory/inventory.module';
import { InventoryValuationModule } from './inventory-valuation/inventory-valuation.module';
import { PaymentMethodsModule } from './payment-methods/payment-methods.module';
import { PaymentsModule } from './payments/payments.module';
import { ProductsModule } from './products/products.module';
import { PurchaseInvoiceAttachmentsModule } from './purchase-invoices/attachments/purchase-invoice-attachments.module';
import { PurchaseInvoicesModule } from './purchase-invoices/purchase-invoices.module';
import { PurchaseReceiptsModule } from './purchase-receipts/purchase-receipts.module';
import { QuotesModule } from './quotes/quotes.module';
import { ReportsModule } from './reports/reports.module';
import { SalesModule } from './sales/sales.module';
import { SireDemoModule } from './sire-demo/sire-demo.module';
import { SupplierPaymentsModule } from './supplier-payments/supplier-payments.module';
import { CountriesModule } from './countries/countries.module';
import { SuppliersModule } from './suppliers/suppliers.module';
import { WarehousesModule } from './warehouses/warehouses.module';
import { UnitsModule } from './units/units.module';
import { UsersModule } from './users/users.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      envFilePath: '.env',
      validate: validateEnv,
    }),
    DatabaseModule,
    AuditModule,
    UsersModule,
    AuthModule,
    CategoriesModule,
    UnitsModule,
    ProductsModule,
    InventoryModule,
    InventoryValuationModule,
    CustomersModule,
    SuppliersModule,
    CountriesModule,
    WarehousesModule,
    QuotesModule,
    SalesModule,
    PaymentMethodsModule,
    PaymentsModule,
    AccountingModule,
    AccountingIntegratedModule,
    PurchaseInvoicesModule,
    PurchaseInvoiceAttachmentsModule,
    PurchaseReceiptsModule,
    SupplierPaymentsModule,
    ImportOperationsModule,
    ReportsModule,
    ConfigurationModule,
    ElectronicInvoicingModule,
    HealthModule,
    // SIRE DEMO: apagado por defecto (fail-closed). Con SIRE_DEMO_ENABLED=false
    // el módulo queda vacío: sin rutas ni Swagger. Ver sire-demo.flags.ts.
    SireDemoModule.register(),
  ],
})
export class AppModule {}
