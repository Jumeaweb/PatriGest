function isProductionBankImportEnabled() {
  return process.env.NODE_ENV === "production" && process.env.PAT_BANK_IMPORT_ENABLED === "1";
}

export function isBankImportPreviewEnabled() {
  return isProductionBankImportEnabled() || (process.env.NODE_ENV === "development" && process.env.PAT_IMPORT_PREVIEW === "1");
}

export function isBankImportWriteEnabled() {
  return isProductionBankImportEnabled() || (process.env.NODE_ENV === "development"
    && process.env.PAT_IMPORT_PREVIEW === "1" && process.env.PAT_BANK_IMPORT_WRITE === "1"
    && /^http:\/\/(127\.0\.0\.1|localhost):\d+\/?$/.test(process.env.NEXT_PUBLIC_SUPABASE_URL ?? ""));
}
