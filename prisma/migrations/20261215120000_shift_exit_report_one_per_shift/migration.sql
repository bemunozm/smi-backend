-- Un reporte de salida por turno: los envíos posteriores actualizan la fila.
-- Sin UNIQUE en shift_id (hay duplicados históricos que no se borran).
ALTER TABLE "shift_exit_report"
  ADD COLUMN "submission_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "card_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "send_count" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- Filas existentes: updated_at = created_at.
UPDATE "shift_exit_report" SET "updated_at" = "created_at";

-- @updatedAt lo escribe Prisma: sin default a nivel de BD (evita drift).
ALTER TABLE "shift_exit_report" ALTER COLUMN "updated_at" DROP DEFAULT;
