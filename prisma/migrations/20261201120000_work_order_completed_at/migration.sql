-- Cuándo pasó la orden de trabajo a COMPLETADA. Se escribe solo en ese cruce
-- (updatedAt lo renuevan escrituras ajenas al cierre). Las ya completadas
-- toman su updatedAt: es la mejor aproximación disponible del cierre.
ALTER TABLE "orden_trabajo" ADD COLUMN "completed_at" TIMESTAMP(3);

UPDATE "orden_trabajo" SET "completed_at" = "updatedAt" WHERE "estado" = 'COMPLETADA';
