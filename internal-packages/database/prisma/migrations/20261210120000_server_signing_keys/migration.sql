ALTER TABLE "RuntimeEnvironment" ADD COLUMN IF NOT EXISTS "publicJwtVerificationKey" JSONB;

ALTER TABLE "RuntimeEnvironment" ADD COLUMN IF NOT EXISTS "serverSigningSecrets" JSONB;
