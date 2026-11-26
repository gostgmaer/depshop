-- Indexes for foreign keys that had none. Additive.
-- Without them every delete of the referenced row (the retention job deletes PriceCheck and
-- ProductOffer in batches) scans the whole referencing table, once per deleted row.
-- On a table that is already large, create these with CREATE INDEX CONCURRENTLY by hand first
-- (outside a transaction); the IF NOT EXISTS makes this migration a no-op afterwards.
CREATE INDEX IF NOT EXISTS "AlertEvaluation_checkId_idx" ON "AlertEvaluation"("checkId");
CREATE INDEX IF NOT EXISTS "AlertEvaluation_offerId_idx" ON "AlertEvaluation"("offerId");
CREATE INDEX IF NOT EXISTS "SearchSourceRun_sourceId_idx" ON "SearchSourceRun"("sourceId");
CREATE INDEX IF NOT EXISTS "AffiliateConversion_payoutId_idx" ON "AffiliateConversion"("payoutId");
CREATE INDEX IF NOT EXISTS "ProductMatchReview_candidateProductId_idx" ON "ProductMatchReview"("candidateProductId");
