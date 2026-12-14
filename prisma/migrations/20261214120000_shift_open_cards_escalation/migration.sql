-- Segundo aviso de equipos abiertos tras el fin de turno (supervisor +
-- administrador). Una sola vez por turno: null = todavía no se insistió.
ALTER TABLE "shift" ADD COLUMN "open_cards_escalated_at" TIMESTAMP(3);
