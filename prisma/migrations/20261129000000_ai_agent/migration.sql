-- AI agent: per-user access flag and instance settings (single row, id = 1).
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "aiAccess" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS "AiSettings" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "name" TEXT NOT NULL DEFAULT '',
    "access" TEXT NOT NULL DEFAULT 'selected',
    "provider" TEXT NOT NULL DEFAULT 'anthropic',
    "models" JSONB NOT NULL DEFAULT '{}',
    "keys" JSONB NOT NULL DEFAULT '{}',
    "ollamaUrl" TEXT NOT NULL DEFAULT '',
    "fallbackProvider" TEXT NOT NULL DEFAULT '',
    "fallbackModel" TEXT NOT NULL DEFAULT '',
    "effort" TEXT NOT NULL DEFAULT 'medium',
    "instructions" TEXT NOT NULL DEFAULT '',
    "allowDelete" BOOLEAN NOT NULL DEFAULT true,
    "allowAdmin" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AiSettings_pkey" PRIMARY KEY ("id")
);
