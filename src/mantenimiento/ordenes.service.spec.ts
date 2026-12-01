import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';

import { ERROR_CODES } from '../common/errors/error-codes';
import { PrismaService } from '../common/prisma/prisma.service';
import { StockService } from '../inventory/stock.service';
import { StorageService } from '../storage/storage.service';
import { DOMAIN_EVENTS } from '../common/events/domain-events';
import { IntervencionesService } from './intervenciones.service';
import { OrdenesService } from './ordenes.service';

const MOCK_ORDEN = {
  id: 'orden_1',
  equipoId: 'CM-003',
  asignadoAId: 'user_mantenedor',
  titulo: 'Frenos con baja respuesta',
  estado: 'PENDIENTE',
  prioridad: 'CRITICA',
  tipo: 'CORRECTIVA',
  origen: 'HALLAZGO',
  origenDetalle: 'P. Soto',
  pautaMilestone: null,
  pautaCycle: null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-02T00:00:00.000Z'),
  tareas: [
    {
      id: 'tarea_1',
      texto: 'Medir espesor de balatas',
      hecha: false,
      posicion: 0,
      planItemId: null,
      notas: null,
      fotoKey: null,
      hechaPorNombre: null,
      hechaAt: null,
    },
  ],
};

/** Orden PREVENTIVA nacida de la pauta — la tarjeta-checklist del tablero. */
const MOCK_PREVENTIVA = {
  ...MOCK_ORDEN,
  id: 'orden_prev',
  tipo: 'PREVENTIVA',
  origen: 'PREVENTIVO',
  origenDetalle: 'Pauta: 250 h · ciclo 1',
  pautaMilestone: 250,
  pautaCycle: 1,
  tareas: [
    {
      id: 'tarea_a',
      texto: 'Cambio de aceite',
      hecha: false,
      posicion: 0,
      planItemId: 'item_a',
      notas: null,
      fotoKey: null,
      hechaPorNombre: null,
      hechaAt: null,
    },
    {
      id: 'tarea_b',
      texto: 'Cambio de filtro',
      hecha: false,
      posicion: 1,
      planItemId: 'item_b',
      notas: null,
      fotoKey: null,
      hechaPorNombre: null,
      hechaAt: null,
    },
  ],
};

const MOCK_MANTENEDOR = { id: 'user_mantenedor', name: 'Mantenedor SMI' };

describe('OrdenesService', () => {
  let service: OrdenesService;
  const ordenTrabajoFindMany = jest.fn();
  const ordenTrabajoFindUnique = jest.fn();
  const ordenTrabajoCreate = jest.fn();
  const ordenTrabajoUpdate = jest.fn();
  const ordenTrabajoDelete = jest.fn();
  const ordenTrabajoFindFirst = jest.fn();
  const ordenTrabajoUpdateMany = jest.fn();
  const intervencionFindMany = jest.fn();
  const intervencionFindUnique = jest.fn();
  const intervencionCreate = jest.fn();
  const deleteBestEffort = jest.fn();
  const tareaOTFindUnique = jest.fn();
  const tareaOTUpdate = jest.fn();
  const tareaOTFindMany = jest.fn();
  const recordUpsert = jest.fn();
  const recordDeleteMany = jest.fn();
  const recordFindMany = jest.fn();
  const recordUpdateMany = jest.fn();
  const recordCreate = jest.fn();
  const recordCount = jest.fn();
  const recordCreateMany = jest.fn();
  const planItemFindMany = jest.fn();
  const planFindUnique = jest.fn();
  const planItemFindUnique = jest.fn();
  const equipmentFindUnique = jest.fn();
  const equipmentUpdate = jest.fn();
  const claimTmp = jest.fn();
  const sign = jest.fn();
  const discard = jest.fn();
  const stockIssue = jest.fn();
  const emitPending = jest.fn();
  const hallazgoFindUnique = jest.fn();
  const hallazgoUpdate = jest.fn();
  const hallazgoUpdateMany = jest.fn();
  const userFindMany = jest.fn();
  const emit = jest.fn();
  const queryRaw = jest.fn();

  beforeEach(async () => {
    ordenTrabajoFindMany.mockReset();
    ordenTrabajoFindUnique.mockReset();
    ordenTrabajoCreate.mockReset();
    ordenTrabajoUpdate.mockReset();
    ordenTrabajoDelete.mockReset();
    // Sin orden de pauta abierta que la orden manual reemplace.
    ordenTrabajoFindFirst.mockReset();
    ordenTrabajoFindFirst.mockResolvedValue(null);
    ordenTrabajoUpdateMany.mockReset();
    ordenTrabajoUpdateMany.mockResolvedValue({ count: 1 });
    intervencionFindMany.mockReset();
    intervencionFindMany.mockResolvedValue([]);
    intervencionFindUnique.mockReset();
    intervencionFindUnique.mockResolvedValue(null);
    intervencionCreate.mockReset();
    deleteBestEffort.mockReset();
    tareaOTFindUnique.mockReset();
    tareaOTUpdate.mockReset();
    tareaOTFindMany.mockReset();
    recordUpsert.mockReset();
    recordDeleteMany.mockReset();
    // Sin mantenciones anteriores con contador: nada contra qué validar.
    recordFindMany.mockReset();
    recordFindMany.mockResolvedValue([]);
    recordUpdateMany.mockReset();
    recordUpdateMany.mockResolvedValue({ count: 2 });
    recordCreate.mockReset();
    recordCount.mockReset();
    recordCount.mockResolvedValue(0);
    recordCreateMany.mockReset();
    planItemFindMany.mockReset();
    planItemFindMany.mockResolvedValue([]);
    planFindUnique.mockReset();
    planFindUnique.mockResolvedValue(null);
    planItemFindUnique.mockReset();
    planItemFindUnique.mockResolvedValue({
      description: 'Cambio de aceite',
      kind: 'LUBRICANTE',
    });
    equipmentFindUnique.mockReset();
    equipmentFindUnique.mockResolvedValue({
      id: 'eq_flota_1',
      controlUnit: 'HOURS',
      currentHourmeter: 245,
      currentMileage: null,
    });
    equipmentUpdate.mockReset();
    stockIssue.mockReset();
    emitPending.mockReset();
    claimTmp.mockReset();
    claimTmp.mockImplementation((key: string) =>
      Promise.resolve(`claimed/${key}`),
    );
    sign.mockReset();
    sign.mockImplementation((key: string) =>
      Promise.resolve(`https://signed/${key}`),
    );
    discard.mockReset();
    hallazgoFindUnique.mockReset();
    hallazgoUpdate.mockReset();
    hallazgoUpdateMany.mockReset();
    // El claim condicional "encuentra y toma" por defecto; cada test de
    // carrera lo pisa con `count: 0`.
    hallazgoUpdateMany.mockResolvedValue({ count: 1 });
    userFindMany.mockReset();
    emit.mockReset();
    queryRaw.mockReset();
    // `update` bloquea siempre la fila (`SELECT ... FOR UPDATE`): existe.
    queryRaw.mockResolvedValue([{ id: 'orden_1' }]);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OrdenesService,
        // La real: `finalizar` escribe la intervención con su lógica (insumos,
        // stock, foto) sobre los mismos mocks de Prisma/Stock/Storage.
        IntervencionesService,
        {
          provide: PrismaService,
          useValue: {
            ordenTrabajo: {
              findMany: ordenTrabajoFindMany,
              findUnique: ordenTrabajoFindUnique,
              findFirst: ordenTrabajoFindFirst,
              create: ordenTrabajoCreate,
              update: ordenTrabajoUpdate,
            },
            intervencion: {
              findMany: intervencionFindMany,
              findUnique: intervencionFindUnique,
            },
            maintenancePlanItem: { findMany: planItemFindMany },
            tareaOT: {
              findUnique: tareaOTFindUnique,
              update: tareaOTUpdate,
            },
            hallazgo: {
              findUnique: hallazgoFindUnique,
              update: hallazgoUpdate,
              updateMany: hallazgoUpdateMany,
            },
            user: { findMany: userFindMany },
            // `resolveEquipmentId` corre fuera de la transacción.
            equipment: {
              findUnique: equipmentFindUnique,
              update: equipmentUpdate,
            },
            // La lectura del cierre se valida antes de abrir la transacción.
            maintenanceRecord: { findMany: recordFindMany },
            maintenancePlan: { findUnique: planFindUnique },
            // Con `X-Expected` la escritura va en una transacción que bloquea
            // la fila: el mock ejecuta el callback con el mismo cliente.
            $queryRaw: queryRaw,
            $transaction: (fn: (tx: unknown) => unknown) =>
              fn({
                ordenTrabajo: {
                  findUnique: ordenTrabajoFindUnique,
                  findMany: ordenTrabajoFindMany,
                  findFirst: ordenTrabajoFindFirst,
                  create: ordenTrabajoCreate,
                  update: ordenTrabajoUpdate,
                  updateMany: ordenTrabajoUpdateMany,
                  delete: ordenTrabajoDelete,
                },
                hallazgo: {
                  findUnique: hallazgoFindUnique,
                  update: hallazgoUpdate,
                  updateMany: hallazgoUpdateMany,
                },
                tareaOT: {
                  update: tareaOTUpdate,
                  findMany: tareaOTFindMany,
                },
                maintenanceRecord: {
                  upsert: recordUpsert,
                  deleteMany: recordDeleteMany,
                  findMany: recordFindMany,
                  updateMany: recordUpdateMany,
                  create: recordCreate,
                  count: recordCount,
                  createMany: recordCreateMany,
                },
                maintenancePlanItem: {
                  findUnique: planItemFindUnique,
                  findMany: planItemFindMany,
                },
                maintenancePlan: { findUnique: planFindUnique },
                equipment: {
                  findUnique: equipmentFindUnique,
                  update: equipmentUpdate,
                },
                intervencion: { create: intervencionCreate },
                $queryRaw: queryRaw,
              }),
          },
        },
        {
          provide: StorageService,
          useValue: { claimTmp, sign, discard, deleteBestEffort },
        },
        { provide: StockService, useValue: { issue: stockIssue, emitPending } },
        { provide: EventEmitter2, useValue: { emit } },
      ],
    }).compile();

    service = module.get<OrdenesService>(OrdenesService);
  });

  it('findAll resuelve el asignado y serializa fechas a ISO', async () => {
    ordenTrabajoFindMany.mockResolvedValue([MOCK_ORDEN]);
    userFindMany.mockResolvedValue([MOCK_MANTENEDOR]);

    const result = await service.findAll();

    expect(result).toEqual([
      {
        id: 'orden_1',
        equipoId: 'CM-003',
        titulo: 'Frenos con baja respuesta',
        estado: 'PENDIENTE',
        prioridad: 'CRITICA',
        tipo: 'CORRECTIVA',
        origen: 'HALLAZGO',
        origenDetalle: 'P. Soto',
        pautaMilestone: null,
        pautaCycle: null,
        asignadoA: { id: 'user_mantenedor', nombre: 'Mantenedor SMI' },
        tareas: [
          {
            id: 'tarea_1',
            texto: 'Medir espesor de balatas',
            hecha: false,
            posicion: 0,
            notas: null,
            fotoUrl: null,
            hechaPorNombre: null,
            hechaAt: null,
          },
        ],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    ]);
  });

  it('findAll filtra por estado cuando se provee', async () => {
    ordenTrabajoFindMany.mockResolvedValue([]);
    userFindMany.mockResolvedValue([]);

    await service.findAll('COMPLETADA');

    expect(ordenTrabajoFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { estado: 'COMPLETADA' } }),
    );
  });

  it('findOne lanza NotFoundException si la orden no existe', async () => {
    ordenTrabajoFindUnique.mockResolvedValue(null);

    await expect(service.findOne('missing')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('findOne devuelve asignadoA: null cuando no hay asignado', async () => {
    ordenTrabajoFindUnique.mockResolvedValue({
      ...MOCK_ORDEN,
      asignadoAId: null,
    });
    userFindMany.mockResolvedValue([]);

    const result = await service.findOne('orden_1');

    expect(result.asignadoA).toBeNull();
  });

  describe('updateTarea', () => {
    const EDITOR = { id: 'user_mantenedor', name: 'Mantenedor SMI' };
    const TAREA_HECHA = {
      id: 'tarea_a',
      texto: 'Cambio de aceite',
      hecha: true,
      posicion: 0,
      notas: 'Aceite 15W-40 nuevo',
      fotoKey: null,
    };

    it('lanza NotFoundException si la tarea no pertenece a la orden', async () => {
      tareaOTFindUnique.mockResolvedValue({
        id: 'tarea_1',
        ordenId: 'otra_orden',
        planItemId: null,
        texto: 'x',
      });

      await expect(
        service.updateTarea('orden_1', 'tarea_1', { hecha: true }, EDITOR),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(tareaOTUpdate).not.toHaveBeenCalled();
    });

    it('en una orden CANCELADA rechaza la marca con 409 y no escribe nada (sync offline tardío)', async () => {
      // La orden del aviso que canceló una preventiva hecha a mano: una
      // marca encolada en un teléfono no puede revivirla ni mover el ancla.
      tareaOTFindUnique.mockResolvedValue({
        id: 'tarea_b',
        ordenId: 'orden_prev',
        planItemId: 'item_b',
        texto: 'Cambio de filtro',
      });
      ordenTrabajoFindUnique.mockResolvedValue({
        ...MOCK_PREVENTIVA,
        estado: 'CANCELADA',
      });

      await expect(
        service.updateTarea(
          'orden_prev',
          'tarea_b',
          { hecha: true, fotoKey: 'tmp/user_mantenedor/foto.jpg' },
          EDITOR,
        ),
      ).rejects.toThrow(
        new ConflictException(
          'La operación está cancelada: ya no se pueden marcar sus tareas.',
        ),
      );
      expect(claimTmp).not.toHaveBeenCalled();
      expect(tareaOTUpdate).not.toHaveBeenCalled();
      expect(recordUpsert).not.toHaveBeenCalled();
      expect(ordenTrabajoUpdate).not.toHaveBeenCalled();
    });

    it('en una orden corriente actualiza la tarea sin tocar estado ni registro del ciclo', async () => {
      tareaOTFindUnique.mockResolvedValue({
        id: 'tarea_1',
        ordenId: 'orden_1',
        planItemId: null,
        texto: 'Medir espesor de balatas',
      });
      ordenTrabajoFindUnique.mockResolvedValue(MOCK_ORDEN);
      tareaOTUpdate.mockResolvedValue({ ...MOCK_ORDEN.tareas[0], hecha: true });

      const result = await service.updateTarea(
        'orden_1',
        'tarea_1',
        { hecha: true },
        EDITOR,
      );

      expect(result.hecha).toBe(true);
      expect(recordUpsert).not.toHaveBeenCalled();
      expect(ordenTrabajoUpdate).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    });

    it('preventiva: marcar guarda notas/foto, escribe el registro del ciclo y pasa a EN_PROCESO', async () => {
      tareaOTFindUnique.mockResolvedValue({
        id: 'tarea_a',
        ordenId: 'orden_prev',
        planItemId: 'item_a',
        texto: 'Cambio de aceite',
      });
      ordenTrabajoFindUnique.mockResolvedValue(MOCK_PREVENTIVA);
      tareaOTUpdate.mockResolvedValue({
        ...TAREA_HECHA,
        fotoKey: 'claimed/tmp/foto.jpg',
      });
      // Queda una pendiente: la orden va a EN_PROCESO, no a COMPLETADA.
      tareaOTFindMany.mockResolvedValue([{ hecha: true }, { hecha: false }]);
      ordenTrabajoUpdate.mockResolvedValue({
        ...MOCK_PREVENTIVA,
        estado: 'EN_PROCESO',
      });

      const result = await service.updateTarea(
        'orden_prev',
        'tarea_a',
        { hecha: true, notas: 'Aceite 15W-40 nuevo', fotoKey: 'tmp/foto.jpg' },
        EDITOR,
      );

      expect(claimTmp).toHaveBeenCalledWith(
        'tmp/foto.jpg',
        EDITOR.id,
        'tarea-photo',
      );
      expect(tareaOTUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            hecha: true,
            notas: 'Aceite 15W-40 nuevo',
            fotoKey: 'claimed/tmp/foto.jpg',
            // El "ver detalle": quién y cuándo quedan en la tarea.
            hechaPorNombre: EDITOR.name,
          }),
        }),
      );
      expect(recordUpsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            planItemId_cycle_milestone: {
              planItemId: 'item_a',
              cycle: 1,
              milestone: 250,
            },
          },
          create: expect.objectContaining({
            equipmentId: MOCK_PREVENTIVA.equipoId,
            counterAt: 245,
            doneByName: EDITOR.name,
            // El registro queda ligado a la orden que lo escribió.
            ordenId: 'orden_prev',
          }),
          update: { ordenId: 'orden_prev' },
        }),
      );
      expect(ordenTrabajoUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ data: { estado: 'EN_PROCESO' } }),
      );
      // La respuesta firma la foto, nunca expone la key.
      expect(result.fotoUrl).toBe('https://signed/claimed/tmp/foto.jpg');
    });

    it('preventiva: con TODAS las tareas hechas la orden pasa sola a COMPLETADA y avisa', async () => {
      tareaOTFindUnique.mockResolvedValue({
        id: 'tarea_b',
        ordenId: 'orden_prev',
        planItemId: 'item_b',
        texto: 'Cambio de filtro',
      });
      ordenTrabajoFindUnique.mockResolvedValue(MOCK_PREVENTIVA);
      tareaOTUpdate.mockResolvedValue({ ...TAREA_HECHA, id: 'tarea_b' });
      tareaOTFindMany.mockResolvedValue([{ hecha: true }, { hecha: true }]);
      ordenTrabajoUpdate.mockResolvedValue({
        ...MOCK_PREVENTIVA,
        estado: 'COMPLETADA',
      });

      await service.updateTarea(
        'orden_prev',
        'tarea_b',
        { hecha: true, notas: 'ok' },
        EDITOR,
      );

      expect(ordenTrabajoUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            estado: 'COMPLETADA',
            completedAt: expect.any(Date) as unknown,
          },
        }),
      );
      // La fecha de cierre se escribe una sola vez, en el cruce.
      const conCierre = (
        ordenTrabajoUpdate.mock.calls as unknown as Array<
          [{ data: Record<string, unknown> }]
        >
      ).filter(([args]) => 'completedAt' in args.data);
      expect(conCierre).toHaveLength(1);
      expect(emit).toHaveBeenCalledWith(
        DOMAIN_EVENTS.ORDEN_COMPLETED,
        expect.objectContaining({ ordenId: 'orden_prev' }),
      );
    });

    it('preventiva: desmarcar borra el registro del ciclo y no inventa transiciones', async () => {
      tareaOTFindUnique.mockResolvedValue({
        id: 'tarea_a',
        ordenId: 'orden_prev',
        planItemId: 'item_a',
        texto: 'Cambio de aceite',
      });
      ordenTrabajoFindUnique.mockResolvedValue({
        ...MOCK_PREVENTIVA,
        estado: 'EN_PROCESO',
      });
      tareaOTUpdate.mockResolvedValue({ ...TAREA_HECHA, hecha: false });
      tareaOTFindMany.mockResolvedValue([{ hecha: false }, { hecha: false }]);

      await service.updateTarea(
        'orden_prev',
        'tarea_a',
        { hecha: false },
        EDITOR,
      );

      expect(recordDeleteMany).toHaveBeenCalledWith({
        where: { planItemId: 'item_a', cycle: 1, milestone: 250 },
      });
      expect(ordenTrabajoUpdate).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    });

    it('los insumos de la tarea se descuentan del stock en la MISMA transacción', async () => {
      tareaOTFindUnique.mockResolvedValue({
        id: 'tarea_a',
        ordenId: 'orden_prev',
        planItemId: 'item_a',
        texto: 'Cambio de aceite',
      });
      ordenTrabajoFindUnique.mockResolvedValue(MOCK_PREVENTIVA);
      tareaOTUpdate.mockResolvedValue(TAREA_HECHA);
      tareaOTFindMany.mockResolvedValue([{ hecha: true }, { hecha: false }]);
      ordenTrabajoUpdate.mockResolvedValue({
        ...MOCK_PREVENTIVA,
        estado: 'EN_PROCESO',
      });

      await service.updateTarea(
        'orden_prev',
        'tarea_a',
        {
          hecha: true,
          notas: 'ok',
          branchId: 'br_faena',
          insumos: [{ insumoId: 'item_aceite', cantidad: 2 }],
        },
        EDITOR,
      );

      expect(stockIssue).toHaveBeenCalledWith(
        {
          itemId: 'item_aceite',
          branchId: 'br_faena',
          quantity: 2,
          reason: 'INTERVENTION',
          performedById: EDITOR.id,
          // `equipoId` de la OT resuelto contra Flota.
          equipmentId: 'eq_flota_1',
          reference: 'orden_prev',
        },
        expect.objectContaining({ events: expect.any(Array) }),
      );
      // Los avisos de stock bajo salen SOLO tras confirmar la transacción.
      expect(emitPending).toHaveBeenCalledTimes(1);
    });

    it('insumos sin bodega: rechaza antes de tocar nada', async () => {
      tareaOTFindUnique.mockResolvedValue({
        id: 'tarea_a',
        ordenId: 'orden_prev',
        planItemId: 'item_a',
        texto: 'Cambio de aceite',
      });
      ordenTrabajoFindUnique.mockResolvedValue(MOCK_PREVENTIVA);

      await expect(
        service.updateTarea(
          'orden_prev',
          'tarea_a',
          { hecha: true, insumos: [{ insumoId: 'item_aceite', cantidad: 2 }] },
          EDITOR,
        ),
      ).rejects.toThrow('Indica la bodega');
      expect(tareaOTUpdate).not.toHaveBeenCalled();
      expect(stockIssue).not.toHaveBeenCalled();
    });

    it('si la transacción falla, la foto reclamada se descarta', async () => {
      tareaOTFindUnique.mockResolvedValue({
        id: 'tarea_a',
        ordenId: 'orden_prev',
        planItemId: 'item_a',
        texto: 'Cambio de aceite',
      });
      ordenTrabajoFindUnique.mockResolvedValue(MOCK_PREVENTIVA);
      tareaOTUpdate.mockRejectedValue(new Error('db caída'));

      await expect(
        service.updateTarea(
          'orden_prev',
          'tarea_a',
          { hecha: true, fotoKey: 'tmp/foto.jpg' },
          EDITOR,
        ),
      ).rejects.toThrow('db caída');
      expect(discard).toHaveBeenCalledWith('claimed/tmp/foto.jpg');
    });
  });

  describe('responsable de la orden (pedido 17/11: no más «Sin asignar»)', () => {
    /** El argumento `data` de la última escritura de la orden. */
    const ultimaData = () => {
      const calls = ordenTrabajoUpdate.mock.calls as unknown as Array<
        [{ data: Record<string, unknown> }]
      >;
      return calls[calls.length - 1][0].data;
    };

    it('quien la pasa a EN_PROCESO queda asignado si no había nadie', async () => {
      ordenTrabajoFindUnique.mockResolvedValue({
        ...MOCK_ORDEN,
        asignadoAId: null,
        estado: 'PENDIENTE',
      });
      ordenTrabajoUpdate.mockResolvedValue({
        ...MOCK_ORDEN,
        estado: 'EN_PROCESO',
      });
      userFindMany.mockResolvedValue([MOCK_MANTENEDOR]);

      await service.update(
        'orden_1',
        { estado: 'EN_PROCESO' } as never,
        MOCK_MANTENEDOR,
      );

      expect(ultimaData().asignadoAId).toBe('user_mantenedor');
    });

    it('no pisa a quien ya estaba asignado', async () => {
      ordenTrabajoFindUnique.mockResolvedValue({
        ...MOCK_ORDEN,
        asignadoAId: 'otro_mantenedor',
        estado: 'PENDIENTE',
      });
      ordenTrabajoUpdate.mockResolvedValue({
        ...MOCK_ORDEN,
        estado: 'EN_PROCESO',
      });
      userFindMany.mockResolvedValue([]);

      await service.update(
        'orden_1',
        { estado: 'EN_PROCESO' } as never,
        MOCK_MANTENEDOR,
      );

      expect(ultimaData().asignadoAId).toBeUndefined();
    });

    it('marcar una tarea deja como responsable a quien la hizo', async () => {
      tareaOTFindUnique.mockResolvedValue({
        id: 'tarea_a',
        ordenId: 'orden_prev',
        planItemId: 'item_a',
        texto: 'Cambio de aceite',
      });
      ordenTrabajoFindUnique.mockResolvedValue({
        ...MOCK_PREVENTIVA,
        asignadoAId: null,
        estado: 'EN_PROCESO',
      });
      tareaOTUpdate.mockResolvedValue({
        id: 'tarea_a',
        texto: 'Cambio de aceite',
        hecha: true,
        posicion: 0,
        notas: null,
        fotoKey: null,
      });
      // Falta otra tarea: la orden no cambia de estado.
      tareaOTFindMany.mockResolvedValue([{ hecha: true }, { hecha: false }]);
      ordenTrabajoUpdate.mockResolvedValue({
        ...MOCK_PREVENTIVA,
        estado: 'EN_PROCESO',
      });

      await service.updateTarea(
        'orden_prev',
        'tarea_a',
        { hecha: true },
        MOCK_MANTENEDOR,
      );

      expect(ultimaData()).toEqual({ asignadoAId: 'user_mantenedor' });
    });
  });

  describe('remove (eliminar una operación)', () => {
    it('borra una operación en proceso y devuelve su hallazgo a ABIERTO', async () => {
      ordenTrabajoFindUnique.mockResolvedValue({
        ...MOCK_ORDEN,
        hallazgoId: 'h1',
        estado: 'EN_PROCESO',
      });

      await expect(
        service.remove('orden_1', {}, MOCK_MANTENEDOR),
      ).resolves.toEqual({ registradaComoHecha: false });

      expect(hallazgoUpdateMany).toHaveBeenCalledWith({
        where: { id: 'h1', estado: 'EN_PROCESO' },
        data: { estado: 'ABIERTO' },
      });
      expect(ordenTrabajoDelete).toHaveBeenCalledWith({
        where: { id: 'orden_1' },
      });
      expect(recordCreateMany).not.toHaveBeenCalled();
      // Los registros que la apuntaban quedan sin orden (no apuntan a una borrada).
      expect(recordUpdateMany).toHaveBeenCalledWith({
        where: { ordenId: 'orden_1' },
        data: { ordenId: null },
      });
    });

    it('una preventiva «ya hecha» registra sus operaciones en el hito antes de borrarse', async () => {
      ordenTrabajoFindUnique.mockResolvedValue({
        ...MOCK_PREVENTIVA,
        equipoId: 'eq_flota_1',
        estado: 'EN_PROCESO',
      });
      planItemFindMany.mockResolvedValue([
        { id: 'item_a', description: 'Cambio de aceite', kind: 'LUBRICANTE' },
        { id: 'item_b', description: 'Cambio de filtro', kind: 'FILTRO' },
      ]);

      await expect(
        service.remove('orden_prev', { yaHecha: true }, MOCK_MANTENEDOR),
      ).resolves.toEqual({ registradaComoHecha: true });

      const calls = recordCreateMany.mock.calls as unknown as Array<
        [{ data: Array<Record<string, unknown>> }]
      >;
      expect(calls[0][0].data).toEqual([
        expect.objectContaining({
          planItemId: 'item_a',
          cycle: 1,
          milestone: 250,
        }),
        expect.objectContaining({
          planItemId: 'item_b',
          cycle: 1,
          milestone: 250,
        }),
      ]);
      expect(ordenTrabajoDelete).toHaveBeenCalledWith({
        where: { id: 'orden_prev' },
      });
    });

    it('«ya hecha» en una orden que no es de la pauta → 400 sin borrar', async () => {
      ordenTrabajoFindUnique.mockResolvedValue({
        ...MOCK_ORDEN,
        estado: 'PENDIENTE',
      });

      await expect(
        service.remove('orden_1', { yaHecha: true }, MOCK_MANTENEDOR),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(ordenTrabajoDelete).not.toHaveBeenCalled();
    });

    it('una orden de pauta anterior al hito estructurado («Pauta: 1.250 h · ciclo 2») también se registra', async () => {
      ordenTrabajoFindUnique.mockResolvedValue({
        ...MOCK_PREVENTIVA,
        equipoId: 'eq_flota_1',
        estado: 'PENDIENTE',
        origenDetalle: 'Pauta: 1.250 h · ciclo 2',
        pautaCycle: null,
        pautaMilestone: null,
        // Sus tareas no apuntan a la pauta.
        tareas: MOCK_PREVENTIVA.tareas.map((t) => ({ ...t, planItemId: null })),
      });
      // Las operaciones de la pauta del equipo que tocan a las 1.250 h.
      planItemFindMany.mockResolvedValue([
        { id: 'item_a', description: 'Cambio de aceite', kind: 'LUBRICANTE' },
        { id: 'item_b', description: 'Cambio de filtro', kind: 'FILTRO' },
      ]);

      await expect(
        service.remove('orden_prev', { yaHecha: true }, MOCK_MANTENEDOR),
      ).resolves.toEqual({ registradaComoHecha: true });

      expect(planItemFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            plan: { equipmentId: 'eq_flota_1' },
            milestones: { has: 1250 },
          },
        }),
      );
      const calls = recordCreateMany.mock.calls as unknown as Array<
        [{ data: Array<Record<string, unknown>> }]
      >;
      expect(calls[0][0].data).toEqual([
        expect.objectContaining({
          planItemId: 'item_a',
          cycle: 2,
          milestone: 1250,
        }),
        expect.objectContaining({
          planItemId: 'item_b',
          cycle: 2,
          milestone: 1250,
        }),
      ]);
      expect(ordenTrabajoDelete).toHaveBeenCalled();
    });

    it('una finalizada no se borra (es historial) → 409', async () => {
      ordenTrabajoFindUnique.mockResolvedValue({
        ...MOCK_ORDEN,
        estado: 'COMPLETADA',
      });

      await expect(
        service.remove('orden_1', {}, MOCK_MANTENEDOR),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(ordenTrabajoDelete).not.toHaveBeenCalled();
    });

    it('borra del bucket las fotos de sus tareas e intervenciones', async () => {
      ordenTrabajoFindUnique.mockResolvedValue({
        ...MOCK_ORDEN,
        estado: 'EN_PROCESO',
        tareas: [{ ...MOCK_ORDEN.tareas[0], fotoKey: 'tareas/t1.jpg' }],
      });
      intervencionFindMany.mockResolvedValue([
        { fotoKey: 'int/i1.jpg', fotos: [{ key: 'int/i1.jpg' }] },
      ]);

      await service.remove('orden_1', {}, MOCK_MANTENEDOR);

      expect(deleteBestEffort).toHaveBeenCalledWith('tareas/t1.jpg');
      expect(deleteBestEffort).toHaveBeenCalledWith('int/i1.jpg');
    });

    it('borra del bucket TODAS las fotos de cada intervención (IntervencionFoto), sin repetir', async () => {
      ordenTrabajoFindUnique.mockResolvedValue({
        ...MOCK_ORDEN,
        estado: 'EN_PROCESO',
      });
      intervencionFindMany.mockResolvedValue([
        {
          fotoKey: 'int/i1.jpg',
          fotos: [{ key: 'int/i1.jpg' }, { key: 'int/i2.jpg' }],
        },
        { fotoKey: null, fotos: [{ key: 'int/i3.jpg' }] },
      ]);

      await service.remove('orden_1', {}, MOCK_MANTENEDOR);

      const borradas = deleteBestEffort.mock.calls.map((c: unknown[]) => c[0]);
      expect(borradas.sort()).toEqual([
        'int/i1.jpg',
        'int/i2.jpg',
        'int/i3.jpg',
      ]);
    });
  });

  describe('update — eventos de dominio', () => {
    it('emite ORDEN_ASSIGNED cuando la orden pasa a ASIGNADA', async () => {
      ordenTrabajoFindUnique.mockResolvedValue({
        ...MOCK_ORDEN,
        estado: 'PENDIENTE',
      });
      ordenTrabajoUpdate.mockResolvedValue({
        ...MOCK_ORDEN,
        estado: 'ASIGNADA',
      });
      userFindMany.mockResolvedValue([MOCK_MANTENEDOR]);

      await service.update(
        'orden_1',
        {
          estado: 'ASIGNADA',
          asignadoAId: 'user_mantenedor',
        } as never,
        MOCK_MANTENEDOR,
      );

      expect(emit).toHaveBeenCalledWith(DOMAIN_EVENTS.ORDEN_ASSIGNED, {
        ordenId: 'orden_1',
        equipoId: 'CM-003',
        asignadoId: 'user_mantenedor',
        titulo: 'Frenos con baja respuesta',
      });
    });

    it('emite ORDEN_COMPLETED cuando la orden pasa a COMPLETADA', async () => {
      ordenTrabajoFindUnique.mockResolvedValue({
        ...MOCK_ORDEN,
        estado: 'EN_PROCESO',
      });
      ordenTrabajoUpdate.mockResolvedValue({
        ...MOCK_ORDEN,
        estado: 'COMPLETADA',
      });
      userFindMany.mockResolvedValue([MOCK_MANTENEDOR]);

      await service.update(
        'orden_1',
        { estado: 'COMPLETADA' } as never,
        MOCK_MANTENEDOR,
      );

      expect(emit).toHaveBeenCalledWith(DOMAIN_EVENTS.ORDEN_COMPLETED, {
        ordenId: 'orden_1',
        equipoId: 'CM-003',
        titulo: 'Frenos con baja respuesta',
      });
    });

    it('no emite nada si el estado no cambia', async () => {
      ordenTrabajoFindUnique.mockResolvedValue({
        ...MOCK_ORDEN,
        estado: 'PENDIENTE',
      });
      ordenTrabajoUpdate.mockResolvedValue({
        ...MOCK_ORDEN,
        estado: 'PENDIENTE',
        titulo: 'Título editado',
      });
      userFindMany.mockResolvedValue([MOCK_MANTENEDOR]);

      await service.update(
        'orden_1',
        {
          titulo: 'Título editado',
        },
        MOCK_MANTENEDOR,
      );

      expect(emit).not.toHaveBeenCalled();
    });
  });

  describe('create con id del cliente (reintento offline)', () => {
    const ID = '11111111-1111-4111-8111-111111111111';
    const dto = {
      id: ID,
      equipoId: 'CM-003',
      titulo: 'Frenos con baja respuesta',
      tareas: [{ texto: 'Medir espesor de balatas' }],
    };

    it('replay del mismo usuario: devuelve la orden sin crear otra', async () => {
      ordenTrabajoFindUnique
        .mockResolvedValueOnce({ createdById: 'u1' })
        .mockResolvedValueOnce({ ...MOCK_ORDEN, id: ID });
      userFindMany.mockResolvedValue([MOCK_MANTENEDOR]);

      const result = await service.create(dto, 'u1');

      expect(result.id).toBe(ID);
      expect(ordenTrabajoCreate).not.toHaveBeenCalled();
    });

    it('id ocupado por otro usuario: 409 ID_CONFLICT', async () => {
      ordenTrabajoFindUnique.mockResolvedValueOnce({ createdById: 'otro' });

      await expect(service.create(dto, 'u1')).rejects.toMatchObject({
        response: { code: ERROR_CODES.ID_CONFLICT },
      });
      expect(ordenTrabajoCreate).not.toHaveBeenCalled();
    });

    it('crea con el id del cliente y el dueño', async () => {
      ordenTrabajoFindUnique.mockResolvedValueOnce(null);
      ordenTrabajoCreate.mockResolvedValue({ ...MOCK_ORDEN, id: ID });
      userFindMany.mockResolvedValue([MOCK_MANTENEDOR]);

      await service.create(dto, 'u1');

      const [{ data }] = ordenTrabajoCreate.mock.calls[0] as [
        { data: Record<string, unknown> },
      ];
      expect(data).toMatchObject({ id: ID, createdById: 'u1' });
    });
  });

  describe('createHistorica (mantención anterior)', () => {
    const DTO = {
      equipoId: 'eq_1',
      fecha: '2025-06-15',
      titulo: 'Mantención 10.000 km',
    };
    const MOCK_HISTORICA = {
      ...MOCK_ORDEN,
      id: 'orden_hist',
      estado: 'COMPLETADA',
      tipo: 'PREVENTIVA',
      origen: 'MANUAL',
      titulo: DTO.titulo,
      asignadoAId: null,
      tareas: [
        {
          ...MOCK_ORDEN.tareas[0],
          texto: DTO.titulo,
          hecha: true,
          hechaAt: new Date('2025-06-15T12:00:00.000Z'),
        },
      ],
    };

    it('crea una OT COMPLETADA con la tarea hecha en la fecha declarada y el código interno del equipo', async () => {
      equipmentFindUnique.mockResolvedValueOnce({
        internalCode: 'CM-003',
        controlUnit: 'HOURS',
      });
      ordenTrabajoCreate.mockResolvedValue(MOCK_HISTORICA);
      userFindMany.mockResolvedValue([]);

      const result = await service.createHistorica(DTO, 'u_admin');

      const [{ data }] = ordenTrabajoCreate.mock.calls[0] as [
        { data: Record<string, unknown> },
      ];
      expect(data).toMatchObject({
        createdById: 'u_admin',
        equipoId: 'CM-003',
        titulo: DTO.titulo,
        estado: 'COMPLETADA',
        tipo: 'PREVENTIVA',
        origen: 'MANUAL',
      });
      // Nace completada: su cierre es cuando se registra, no la fecha
      // declarada de la mantención.
      expect(data.completedAt).toBeInstanceOf(Date);
      expect((data.completedAt as Date).getTime()).toBeGreaterThan(
        Date.now() - 60_000,
      );
      // Mediodía UTC, no medianoche: en hora de Chile una medianoche UTC se
      // mostraría como el día anterior.
      expect(data.tareas).toEqual({
        create: [
          {
            texto: DTO.titulo,
            hecha: true,
            posicion: 0,
            hechaAt: new Date('2025-06-15T12:00:00.000Z'),
            hechaPorNombre: null,
            notas: null,
          },
        ],
      });
      expect(result.estado).toBe('COMPLETADA');
    });

    it('acepta el código interno como equipoId (segunda búsqueda)', async () => {
      equipmentFindUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({
        internalCode: 'CM-003',
        controlUnit: 'HOURS',
      });
      ordenTrabajoCreate.mockResolvedValue(MOCK_HISTORICA);
      userFindMany.mockResolvedValue([]);

      await service.createHistorica({ ...DTO, equipoId: 'CM-003' }, 'u_admin');

      const [{ data }] = ordenTrabajoCreate.mock.calls[0] as [
        { data: Record<string, unknown> },
      ];
      expect(data).toMatchObject({ equipoId: 'CM-003' });
    });

    it('guarda quién la hizo y la lectura como nota, en km para un liviano', async () => {
      equipmentFindUnique.mockResolvedValueOnce({
        internalCode: 'TLRV40',
        controlUnit: 'KM',
      });
      ordenTrabajoCreate.mockResolvedValue(MOCK_HISTORICA);
      userFindMany.mockResolvedValue([]);

      await service.createHistorica(
        { ...DTO, realizadaPor: '  Taller externo Díaz  ', lectura: 84306 },
        'u_admin',
      );

      const [{ data }] = ordenTrabajoCreate.mock.calls[0] as [
        { data: { tareas: { create: Record<string, unknown>[] } } },
      ];
      expect(data.tareas.create[0]).toMatchObject({
        hechaPorNombre: 'Taller externo Díaz',
        notas: 'Kilometraje al momento de la mantención: 84.306 km',
      });
    });

    it('la lectura de un pesado queda como horómetro en horas', async () => {
      equipmentFindUnique.mockResolvedValueOnce({
        internalCode: 'CM-003',
        controlUnit: 'HOURS',
      });
      ordenTrabajoCreate.mockResolvedValue(MOCK_HISTORICA);
      userFindMany.mockResolvedValue([]);

      await service.createHistorica({ ...DTO, lectura: 1250.5 }, 'u_admin');

      const [{ data }] = ordenTrabajoCreate.mock.calls[0] as [
        { data: { tareas: { create: Record<string, unknown>[] } } },
      ];
      expect(data.tareas.create[0]).toMatchObject({
        notas: 'Horómetro al momento de la mantención: 1.250,5 h',
      });
    });

    it('rechaza una fecha futura', async () => {
      await expect(
        service.createHistorica({ ...DTO, fecha: '2999-01-01' }, 'u_admin'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(ordenTrabajoCreate).not.toHaveBeenCalled();
    });

    it('404 si el equipo no existe ni por id ni por código', async () => {
      equipmentFindUnique.mockResolvedValue(null);

      await expect(
        service.createHistorica(DTO, 'u_admin'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(ordenTrabajoCreate).not.toHaveBeenCalled();
    });

    describe('con registros estructurados (ancla)', () => {
      const PESADO = {
        id: 'eq_flota_1',
        internalCode: 'CM-003',
        equipmentClass: 'HEAVY',
        controlUnit: 'HOURS',
        currentHourmeter: 1_300,
        currentMileage: null,
      };
      const LIVIANO = {
        id: 'eq_liv',
        internalCode: 'CM-010',
        equipmentClass: 'LIGHT',
        controlUnit: 'KM',
        currentHourmeter: null,
        currentMileage: 31_000,
      };
      const PLAN = {
        milestones: [250, 500],
        initialMilestone: 50,
        items: [
          {
            id: 'item_a',
            description: 'Cambio de aceite',
            kind: 'ACEITE',
            milestones: [250, 500],
          },
          {
            id: 'item_b',
            description: 'Cambio de correa',
            kind: 'CORREA',
            milestones: [500],
          },
        ],
      };

      beforeEach(() => {
        ordenTrabajoCreate.mockResolvedValue(MOCK_HISTORICA);
        userFindMany.mockResolvedValue([{ id: 'u_admin', name: 'Admin SMI' }]);
        planFindUnique.mockResolvedValue(PLAN);
      });

      it('historica with milestone writes one record per item at that milestone', async () => {
        equipmentFindUnique.mockResolvedValue(PESADO);

        await service.createHistorica(
          { ...DTO, milestone: 500, lectura: 1_250 },
          'u_admin',
        );

        // 1.250 h con ciclo de 500 h = vuelta 3.
        expect(recordUpsert).toHaveBeenCalledTimes(2);
        const doneAt = new Date('2025-06-15T12:00:00.000Z');
        expect(recordUpsert).toHaveBeenCalledWith({
          where: {
            planItemId_cycle_milestone: {
              planItemId: 'item_b',
              cycle: 3,
              milestone: 500,
            },
          },
          create: {
            equipmentId: 'eq_flota_1',
            planItemId: 'item_b',
            cycle: 3,
            milestone: 500,
            description: 'Cambio de correa',
            kind: 'CORREA',
            counterAt: 1_250,
            doneAt,
            doneById: 'u_admin',
            doneByName: 'Admin SMI',
            // El ancla queda ligada a la orden de la mantención anterior.
            ordenId: 'orden_hist',
          },
          update: { counterAt: 1_250, doneAt, ordenId: 'orden_hist' },
        });
        expect(ordenTrabajoCreate).toHaveBeenCalledTimes(1);
      });

      it('historica con el hito inicial escribe la vuelta 1 y prefiere realizadaPor', async () => {
        equipmentFindUnique.mockResolvedValue(PESADO);
        planFindUnique.mockResolvedValue({
          ...PLAN,
          items: [{ ...PLAN.items[0], milestones: [50, 250] }, PLAN.items[1]],
        });

        await service.createHistorica(
          { ...DTO, milestone: 50, lectura: 60, realizadaPor: ' Taller Díaz ' },
          'u_admin',
        );

        expect(recordUpsert).toHaveBeenCalledTimes(1);
        const [{ create }] = recordUpsert.mock.calls[0] as [
          { create: Record<string, unknown> },
        ];
        expect(create).toMatchObject({
          cycle: 1,
          milestone: 50,
          doneByName: 'Taller Díaz',
        });
      });

      it('historica on light without plan writes SERVICIO anchor', async () => {
        equipmentFindUnique.mockResolvedValue(LIVIANO);
        planFindUnique.mockResolvedValue(null);
        recordCount.mockResolvedValue(2);

        await service.createHistorica({ ...DTO, lectura: 30_000 }, 'u_admin');

        expect(recordCreate).toHaveBeenCalledWith({
          data: {
            equipmentId: 'eq_liv',
            planItemId: null,
            kind: 'SERVICIO',
            milestone: 10_000,
            cycle: 3,
            description: DTO.titulo,
            counterAt: 30_000,
            doneById: 'u_admin',
            doneByName: 'Admin SMI',
            ordenId: 'orden_hist',
            doneAt: new Date('2025-06-15T12:00:00.000Z'),
          },
        });
        expect(recordUpsert).not.toHaveBeenCalled();
      });

      it('una CORRECTIVA con hito se rechaza: solo una preventiva cuenta para la pauta', async () => {
        equipmentFindUnique.mockResolvedValue(PESADO);

        await expect(
          service.createHistorica(
            { ...DTO, tipo: 'CORRECTIVA', milestone: 500, lectura: 1_250 },
            'u_admin',
          ),
        ).rejects.toThrow(
          new BadRequestException(
            'Solo una mantención preventiva cuenta para la pauta.',
          ),
        );
        expect(ordenTrabajoCreate).not.toHaveBeenCalled();
        expect(recordUpsert).not.toHaveBeenCalled();
      });

      it('una CORRECTIVA de un liviano sin pauta no escribe el servicio (ancla)', async () => {
        equipmentFindUnique.mockResolvedValue(LIVIANO);
        planFindUnique.mockResolvedValue(null);
        recordCount.mockResolvedValue(2);

        await service.createHistorica(
          { ...DTO, tipo: 'CORRECTIVA', lectura: 30_000 },
          'u_admin',
        );

        expect(ordenTrabajoCreate).toHaveBeenCalledTimes(1);
        expect(recordCreate).not.toHaveBeenCalled();
        expect(recordUpsert).not.toHaveBeenCalled();
      });

      it('historica milestone without lectura is rejected', async () => {
        equipmentFindUnique.mockResolvedValue(PESADO);

        await expect(
          service.createHistorica({ ...DTO, milestone: 500 }, 'u_admin'),
        ).rejects.toThrow(
          new BadRequestException(
            'Indica el horómetro/kilometraje de la mantención',
          ),
        );
        expect(ordenTrabajoCreate).not.toHaveBeenCalled();
        expect(recordUpsert).not.toHaveBeenCalled();
      });

      it('historica milestone not in plan is rejected', async () => {
        equipmentFindUnique.mockResolvedValue(PESADO);

        await expect(
          service.createHistorica(
            { ...DTO, milestone: 750, lectura: 700 },
            'u_admin',
          ),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(ordenTrabajoCreate).not.toHaveBeenCalled();
        expect(recordUpsert).not.toHaveBeenCalled();
      });

      it('historica milestone without items is rejected', async () => {
        equipmentFindUnique.mockResolvedValue(PESADO);
        planFindUnique.mockResolvedValue({
          ...PLAN,
          milestones: [250, 500, 750],
        });

        await expect(
          service.createHistorica(
            { ...DTO, milestone: 750, lectura: 700 },
            'u_admin',
          ),
        ).rejects.toThrow(
          new BadRequestException(
            'Esa mantención no tiene operaciones en la pauta',
          ),
        );
        expect(ordenTrabajoCreate).not.toHaveBeenCalled();
      });

      it('historica lectura above current counter is rejected', async () => {
        equipmentFindUnique.mockResolvedValue(PESADO);

        await expect(
          service.createHistorica(
            { ...DTO, milestone: 500, lectura: 1_400 },
            'u_admin',
          ),
        ).rejects.toThrow(
          new BadRequestException(
            'La lectura de la mantención (1.400) no puede ser mayor que la lectura actual del equipo (1.300).',
          ),
        );
        expect(ordenTrabajoCreate).not.toHaveBeenCalled();
        expect(recordUpsert).not.toHaveBeenCalled();
      });

      it('sin milestone en un equipo con pauta no escribe registros (flujo de la ficha)', async () => {
        equipmentFindUnique.mockResolvedValue(PESADO);

        await service.createHistorica({ ...DTO, lectura: 1_000 }, 'u_admin');

        expect(recordUpsert).not.toHaveBeenCalled();
        expect(recordCreate).not.toHaveBeenCalled();
        expect(ordenTrabajoCreate).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('update con X-Expected', () => {
    beforeEach(() => {
      queryRaw.mockResolvedValue([{ id: 'orden_1' }]);
      userFindMany.mockResolvedValue([MOCK_MANTENEDOR]);
    });

    it('si otro cambió el estado: 409 STALE_UPDATE, no escribe y no emite', async () => {
      ordenTrabajoFindUnique
        .mockResolvedValueOnce({ ...MOCK_ORDEN, estado: 'PENDIENTE' })
        .mockResolvedValueOnce({
          estado: 'CANCELADA',
          asignadoAId: null,
          prioridad: 'CRITICA',
          titulo: 'Frenos con baja respuesta',
        });

      await expect(
        service.update('orden_1', { estado: 'COMPLETADA' }, MOCK_MANTENEDOR, {
          estado: 'PENDIENTE',
        }),
      ).rejects.toMatchObject({
        response: { code: ERROR_CODES.STALE_UPDATE },
      });
      expect(ordenTrabajoUpdate).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    });

    it('la transición se evalúa contra el estado bajo bloqueo y el evento sale tras confirmar', async () => {
      ordenTrabajoFindUnique
        .mockResolvedValueOnce({ ...MOCK_ORDEN, estado: 'PENDIENTE' })
        .mockResolvedValueOnce({
          estado: 'PENDIENTE',
          asignadoAId: 'user_mantenedor',
          prioridad: 'CRITICA',
          titulo: 'Frenos con baja respuesta',
        });
      ordenTrabajoUpdate.mockResolvedValue({
        ...MOCK_ORDEN,
        estado: 'COMPLETADA',
      });

      await service.update(
        'orden_1',
        { estado: 'COMPLETADA' },
        MOCK_MANTENEDOR,
        { estado: 'PENDIENTE' },
      );

      expect(emit).toHaveBeenCalledWith(
        DOMAIN_EVENTS.ORDEN_COMPLETED,
        expect.objectContaining({ ordenId: 'orden_1' }),
      );
    });

    it('el reintento de una edición ya aplicada pasa sin emitir de nuevo', async () => {
      ordenTrabajoFindUnique
        .mockResolvedValueOnce({ ...MOCK_ORDEN, estado: 'COMPLETADA' })
        .mockResolvedValueOnce({
          estado: 'COMPLETADA',
          asignadoAId: 'user_mantenedor',
          prioridad: 'CRITICA',
          titulo: 'Frenos con baja respuesta',
        });
      ordenTrabajoUpdate.mockResolvedValue({
        ...MOCK_ORDEN,
        estado: 'COMPLETADA',
      });

      await service.update(
        'orden_1',
        { estado: 'COMPLETADA' },
        MOCK_MANTENEDOR,
        { estado: 'PENDIENTE' },
      );

      expect(emit).not.toHaveBeenCalled();
    });

    it('si la escritura falla dentro de la transacción no se emite nada', async () => {
      ordenTrabajoFindUnique
        .mockResolvedValueOnce({ ...MOCK_ORDEN, estado: 'PENDIENTE' })
        .mockResolvedValueOnce({
          estado: 'PENDIENTE',
          asignadoAId: 'user_mantenedor',
          prioridad: 'CRITICA',
          titulo: 'Frenos con baja respuesta',
        });
      ordenTrabajoUpdate.mockRejectedValue(new Error('boom'));

      await expect(
        service.update('orden_1', { estado: 'COMPLETADA' }, MOCK_MANTENEDOR, {
          estado: 'PENDIENTE',
        }),
      ).rejects.toThrow('boom');
      expect(emit).not.toHaveBeenCalled();
    });
  });

  describe('update — estado del equipo al completar ("Finalizar tarea")', () => {
    const enProceso = { ...MOCK_ORDEN, estado: 'EN_PROCESO' };

    beforeEach(() => {
      userFindMany.mockResolvedValue([MOCK_MANTENEDOR]);
    });

    it('a COMPLETADA con equipmentStatus: deja el equipo en ese estado dentro de la transacción', async () => {
      ordenTrabajoFindUnique.mockResolvedValue(enProceso);
      ordenTrabajoUpdate.mockResolvedValue({
        ...enProceso,
        estado: 'COMPLETADA',
      });

      await service.update(
        'orden_1',
        {
          estado: 'COMPLETADA',
          equipmentStatus: 'OUT_OF_SERVICE',
        },
        MOCK_MANTENEDOR,
      );

      // `equipoId` de la OT ('CM-003') resuelto contra Flota, como en insumos.
      expect(equipmentUpdate).toHaveBeenCalledWith({
        where: { id: 'eq_flota_1' },
        data: { status: 'OUT_OF_SERVICE' },
      });
    });

    it('equipmentStatus sin pasar a COMPLETADA: 400 y no escribe nada', async () => {
      ordenTrabajoFindUnique.mockResolvedValue(enProceso);

      await expect(
        service.update(
          'orden_1',
          {
            titulo: 'Otro título',
            equipmentStatus: 'OPERATIONAL',
          },
          MOCK_MANTENEDOR,
        ),
      ).rejects.toMatchObject({ status: 400 });
      expect(ordenTrabajoUpdate).not.toHaveBeenCalled();
      expect(equipmentUpdate).not.toHaveBeenCalled();
    });

    it('equipo no resoluble (texto libre): completa la orden sin tocar Flota', async () => {
      ordenTrabajoFindUnique.mockResolvedValue(enProceso);
      ordenTrabajoUpdate.mockResolvedValue({
        ...enProceso,
        estado: 'COMPLETADA',
      });
      equipmentFindUnique.mockResolvedValue(null);

      await service.update(
        'orden_1',
        {
          estado: 'COMPLETADA',
          equipmentStatus: 'OPERATIONAL',
        },
        MOCK_MANTENEDOR,
      );

      expect(ordenTrabajoUpdate).toHaveBeenCalled();
      expect(equipmentUpdate).not.toHaveBeenCalled();
    });

    it('con X-Expected el equipo también se actualiza (misma transacción del cierre)', async () => {
      queryRaw.mockResolvedValue([{ id: 'orden_1' }]);
      ordenTrabajoFindUnique
        .mockResolvedValueOnce(enProceso)
        .mockResolvedValueOnce({
          estado: 'EN_PROCESO',
          asignadoAId: 'user_mantenedor',
          prioridad: 'CRITICA',
          titulo: 'Frenos con baja respuesta',
        });
      ordenTrabajoUpdate.mockResolvedValue({
        ...enProceso,
        estado: 'COMPLETADA',
      });

      await service.update(
        'orden_1',
        { estado: 'COMPLETADA', equipmentStatus: 'OPERATIONAL' },
        MOCK_MANTENEDOR,
        { estado: 'EN_PROCESO' },
      );

      expect(equipmentUpdate).toHaveBeenCalledWith({
        where: { id: 'eq_flota_1' },
        data: { status: 'OPERATIONAL' },
      });
    });
  });

  describe('orden ligada a un hallazgo (taller)', () => {
    const CREATE_DTO = {
      equipoId: 'CM-003',
      titulo: 'Reparación de frenos',
      prioridad: 'CRITICA' as const,
      tipo: 'CORRECTIVA' as const,
      origen: 'HALLAZGO' as const,
      hallazgoId: 'hallazgo_1',
    };

    it('un hallazgo de ZONA no inicia una orden de taller', async () => {
      hallazgoFindUnique.mockResolvedValue({ id: 'hallazgo_1', tipo: 'ZONA' });

      await expect(service.create(CREATE_DTO, 'user_1')).rejects.toThrow(
        'Un hallazgo de zona no se atiende en el taller.',
      );
      expect(hallazgoUpdateMany).not.toHaveBeenCalled();
      expect(ordenTrabajoCreate).not.toHaveBeenCalled();
    });

    it('create con hallazgoId toma el hallazgo con un claim CONDICIONAL atómico', async () => {
      hallazgoFindUnique.mockResolvedValue({
        id: 'hallazgo_1',
        estado: 'ABIERTO',
      });
      ordenTrabajoCreate.mockResolvedValue({
        ...MOCK_ORDEN,
        hallazgoId: 'hallazgo_1',
      });
      userFindMany.mockResolvedValue([MOCK_MANTENEDOR]);

      const result = await service.create(CREATE_DTO, 'user_1');

      expect(result.hallazgoId).toBe('hallazgo_1');
      // updateMany con la condición de estado: dos claims concurrentes no
      // pueden ganar los dos (el segundo ve count: 0).
      expect(hallazgoUpdateMany).toHaveBeenCalledWith({
        where: { id: 'hallazgo_1', estado: 'ABIERTO' },
        data: { estado: 'EN_PROCESO' },
      });
    });

    it('create con hallazgo que no está ABIERTO: 409 y no crea la orden', async () => {
      hallazgoFindUnique.mockResolvedValue({
        id: 'hallazgo_1',
        estado: 'EN_PROCESO',
      });
      hallazgoUpdateMany.mockResolvedValue({ count: 0 });

      await expect(service.create(CREATE_DTO, 'user_1')).rejects.toThrow(
        'El hallazgo ya está en proceso o cerrado',
      );
      expect(ordenTrabajoCreate).not.toHaveBeenCalled();
    });

    it('carrera: el hallazgo se veía ABIERTO pero otro lo tomó primero → 409, sin OT duplicada', async () => {
      // El findUnique del 404 lo vio ABIERTO, pero entre medio otro create ganó
      // el claim: updateMany devuelve count 0 y este create pierde limpio.
      hallazgoFindUnique.mockResolvedValue({
        id: 'hallazgo_1',
        estado: 'ABIERTO',
      });
      hallazgoUpdateMany.mockResolvedValue({ count: 0 });

      await expect(service.create(CREATE_DTO, 'user_1')).rejects.toThrow(
        'El hallazgo ya está en proceso o cerrado',
      );
      expect(ordenTrabajoCreate).not.toHaveBeenCalled();
    });

    it('create con hallazgo inexistente: 404', async () => {
      hallazgoFindUnique.mockResolvedValue(null);

      await expect(service.create(CREATE_DTO, 'user_1')).rejects.toThrow(
        NotFoundException,
      );
      expect(ordenTrabajoCreate).not.toHaveBeenCalled();
    });

    it('update a COMPLETADA cierra el hallazgo ligado', async () => {
      const enProceso = {
        ...MOCK_ORDEN,
        estado: 'EN_PROCESO',
        hallazgoId: 'hallazgo_1',
      };
      ordenTrabajoFindUnique.mockResolvedValue(enProceso);
      ordenTrabajoUpdate.mockResolvedValue({
        ...enProceso,
        estado: 'COMPLETADA',
      });
      userFindMany.mockResolvedValue([MOCK_MANTENEDOR]);

      await service.update(
        'orden_1',
        { estado: 'COMPLETADA' },
        MOCK_MANTENEDOR,
      );

      // Condicionado a EN_PROCESO: no pisa un cierre manual del supervisor.
      expect(hallazgoUpdateMany).toHaveBeenCalledWith({
        where: { id: 'hallazgo_1', estado: 'EN_PROCESO' },
        data: { estado: 'CERRADO' },
      });
    });

    it('update a CANCELADA devuelve el hallazgo a ABIERTO (vuelve a la bandeja)', async () => {
      const enProceso = {
        ...MOCK_ORDEN,
        estado: 'EN_PROCESO',
        hallazgoId: 'hallazgo_1',
      };
      ordenTrabajoFindUnique.mockResolvedValue(enProceso);
      ordenTrabajoUpdate.mockResolvedValue({
        ...enProceso,
        estado: 'CANCELADA',
      });
      userFindMany.mockResolvedValue([MOCK_MANTENEDOR]);

      await service.update('orden_1', { estado: 'CANCELADA' }, MOCK_MANTENEDOR);

      expect(hallazgoUpdateMany).toHaveBeenCalledWith({
        where: { id: 'hallazgo_1', estado: 'EN_PROCESO' },
        data: { estado: 'ABIERTO' },
      });
    });

    it('update sin cruce de estado no toca el hallazgo', async () => {
      const enProceso = {
        ...MOCK_ORDEN,
        estado: 'EN_PROCESO',
        hallazgoId: 'hallazgo_1',
      };
      ordenTrabajoFindUnique.mockResolvedValue(enProceso);
      ordenTrabajoUpdate.mockResolvedValue({
        ...enProceso,
        titulo: 'Otro título',
      });
      userFindMany.mockResolvedValue([MOCK_MANTENEDOR]);

      await service.update(
        'orden_1',
        { titulo: 'Otro título' },
        MOCK_MANTENEDOR,
      );

      expect(hallazgoUpdate).not.toHaveBeenCalled();
      expect(hallazgoUpdateMany).not.toHaveBeenCalled();
    });
  });

  describe('lectura de la mantención al completar (ancla)', () => {
    /** La OT que crea `checkLightServices` para un liviano sin pauta. */
    const MOCK_LIVIANO = {
      ...MOCK_ORDEN,
      id: 'orden_liv',
      equipoId: 'eq_liv',
      titulo: 'Mantención 30.000 km · CM-010',
      estado: 'EN_PROCESO',
      tipo: 'PREVENTIVA',
      origen: 'PREVENTIVO',
      origenDetalle: 'Livianos: mantención de 30.000 km',
    };
    const CAMIONETA = {
      id: 'eq_liv',
      equipmentClass: 'LIGHT',
      controlUnit: 'KM',
      currentHourmeter: null,
      currentMileage: 31_500,
    };

    /** El último tick de la orden de pauta: la orden pasa sola a COMPLETADA. */
    const ultimoTick = (dto: { lecturaMantencion?: number }) => {
      tareaOTFindUnique.mockResolvedValue({
        id: 'tarea_b',
        ordenId: 'orden_prev',
        planItemId: 'item_b',
        texto: 'Cambio de filtro',
      });
      ordenTrabajoFindUnique.mockResolvedValue({
        ...MOCK_PREVENTIVA,
        estado: 'EN_PROCESO',
      });
      tareaOTUpdate.mockResolvedValue({
        id: 'tarea_b',
        texto: 'Cambio de filtro',
        hecha: true,
        posicion: 1,
        notas: null,
        fotoKey: null,
      });
      tareaOTFindMany.mockResolvedValue([{ hecha: true }, { hecha: true }]);
      ordenTrabajoUpdate.mockResolvedValue({
        ...MOCK_PREVENTIVA,
        estado: 'COMPLETADA',
      });
      return service.updateTarea(
        'orden_prev',
        'tarea_b',
        { hecha: true, ...dto },
        MOCK_MANTENEDOR,
      );
    };

    /** El argumento de la última llamada a un mock sin tipar: afirmarlo con
     * `expect.any()` dentro de un literal dispara `no-unsafe-assignment`. */
    const ultimaLlamada = (mockFn: jest.Mock) => {
      const calls = mockFn.mock.calls as unknown as Array<
        [{ where: Record<string, unknown>; data: Record<string, unknown> }]
      >;
      return calls[calls.length - 1][0];
    };

    beforeEach(() => {
      userFindMany.mockResolvedValue([MOCK_MANTENEDOR]);
    });

    it('last tick with lecturaMantencion rewrites counterAt of the milestone records', async () => {
      await ultimoTick({ lecturaMantencion: 240 });

      const { where, data } = ultimaLlamada(recordUpdateMany);
      expect(where).toEqual({
        equipmentId: { in: ['eq_flota_1', 'CM-003'] },
        planItemId: { not: null },
        cycle: 1,
        milestone: 250,
      });
      expect(data.counterAt).toBe(240);
      expect(data.doneAt).toBeInstanceOf(Date);
      expect(ordenTrabajoUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            estado: 'COMPLETADA',
            completedAt: expect.any(Date) as unknown,
          },
        }),
      );
    });

    it('completion without lecturaMantencion uses the current counter', async () => {
      await ultimoTick({});

      expect(ultimaLlamada(recordUpdateMany).data.counterAt).toBe(245);
    });

    it('lecturaMantencion above current counter is rejected and nothing is written', async () => {
      await expect(ultimoTick({ lecturaMantencion: 300 })).rejects.toThrow(
        new BadRequestException(
          'La lectura de la mantención (300) no puede ser mayor que la lectura actual del equipo (245).',
        ),
      );
      expect(tareaOTUpdate).not.toHaveBeenCalled();
      expect(recordUpsert).not.toHaveBeenCalled();
      expect(recordUpdateMany).not.toHaveBeenCalled();
      expect(ordenTrabajoUpdate).not.toHaveBeenCalled();
    });

    it('lecturaMantencion below previous anchor is rejected', async () => {
      equipmentFindUnique.mockResolvedValue({
        id: 'eq_flota_1',
        equipmentClass: 'HEAVY',
        controlUnit: 'HOURS',
        currentHourmeter: 1_300,
        currentMileage: null,
      });
      recordFindMany.mockResolvedValue([
        {
          equipmentId: 'eq_flota_1',
          milestone: 500,
          cycle: 0,
          counterAt: 1_200,
          doneAt: new Date('2026-10-01T12:00:00.000Z'),
        },
      ]);

      await expect(ultimoTick({ lecturaMantencion: 1_100 })).rejects.toThrow(
        new BadRequestException(
          'La lectura de la mantención (1.100) no puede ser menor que la de la mantención anterior (1.200).',
        ),
      );
      expect(tareaOTUpdate).not.toHaveBeenCalled();
      expect(recordUpdateMany).not.toHaveBeenCalled();
    });

    it('la mantención anterior no cuenta los registros de esta misma orden (marcados al tickear)', async () => {
      await ultimoTick({ lecturaMantencion: 240 });

      // Los registros de este hito y vuelta ya pueden ser el ancla: corregir
      // la lectura hacia abajo no puede chocar contra sí misma.
      const { where } = ultimaLlamada(recordFindMany);
      expect(where.planItemId).toEqual({ not: null });
      expect(where.NOT).toEqual({ cycle: 1, milestone: 250 });
    });

    it('completing a light service OT creates the SERVICIO anchor record', async () => {
      ordenTrabajoFindUnique.mockResolvedValue(MOCK_LIVIANO);
      ordenTrabajoUpdate.mockResolvedValue({
        ...MOCK_LIVIANO,
        estado: 'COMPLETADA',
      });
      equipmentFindUnique.mockResolvedValue(CAMIONETA);
      recordCount.mockResolvedValue(2);

      await service.update(
        'orden_liv',
        { estado: 'COMPLETADA', lecturaMantencion: 31_000 },
        MOCK_MANTENEDOR,
      );

      expect(recordCount).toHaveBeenCalledWith({
        where: { equipmentId: 'eq_liv', planItemId: null, kind: 'SERVICIO' },
      });
      expect(recordCreate).toHaveBeenCalledWith({
        data: {
          equipmentId: 'eq_liv',
          planItemId: null,
          kind: 'SERVICIO',
          milestone: 10_000,
          cycle: 3,
          description: 'Mantención 30.000 km · CM-010',
          counterAt: 31_000,
          doneById: MOCK_MANTENEDOR.id,
          doneByName: MOCK_MANTENEDOR.name,
          // El servicio queda ligado a la orden que lo cerró.
          ordenId: 'orden_liv',
        },
      });
    });

    it('un liviano con pauta no escribe el ancla de servicio', async () => {
      ordenTrabajoFindUnique.mockResolvedValue(MOCK_LIVIANO);
      ordenTrabajoUpdate.mockResolvedValue({
        ...MOCK_LIVIANO,
        estado: 'COMPLETADA',
      });
      equipmentFindUnique.mockResolvedValue(CAMIONETA);
      planFindUnique.mockResolvedValue({ id: 'plan_1' });

      await service.update(
        'orden_liv',
        { estado: 'COMPLETADA', lecturaMantencion: 31_000 },
        MOCK_MANTENEDOR,
      );

      expect(recordCreate).not.toHaveBeenCalled();
      expect(ordenTrabajoUpdate).toHaveBeenCalled();
    });

    it('lecturaMantencion on a non-completing update is rejected', async () => {
      ordenTrabajoFindUnique.mockResolvedValue(MOCK_LIVIANO);

      await expect(
        service.update(
          'orden_liv',
          { titulo: 'Otro título', lecturaMantencion: 31_000 },
          MOCK_MANTENEDOR,
        ),
      ).rejects.toThrow(
        new BadRequestException(
          'La lectura de la mantención solo se informa al completar la orden',
        ),
      );
      expect(ordenTrabajoUpdate).not.toHaveBeenCalled();
      expect(recordCreate).not.toHaveBeenCalled();
    });

    it('el reintento de un cierre ya aplicado no vuelve a escribir el ancla', async () => {
      ordenTrabajoFindUnique.mockResolvedValue({
        ...MOCK_LIVIANO,
        estado: 'COMPLETADA',
      });
      ordenTrabajoUpdate.mockResolvedValue({
        ...MOCK_LIVIANO,
        estado: 'COMPLETADA',
      });
      equipmentFindUnique.mockResolvedValue(CAMIONETA);

      await service.update(
        'orden_liv',
        { estado: 'COMPLETADA', lecturaMantencion: 31_000 },
        MOCK_MANTENEDOR,
      );

      expect(recordCreate).not.toHaveBeenCalled();
    });

    it('a close whose in-transaction state is already COMPLETADA writes no SERVICIO record', async () => {
      // Fuera de la transacción se veía EN_PROCESO; bajo el bloqueo, otro
      // cierre (un reintento offline) ya la dejó COMPLETADA.
      ordenTrabajoFindUnique
        .mockResolvedValueOnce(MOCK_LIVIANO)
        .mockResolvedValueOnce({ ...MOCK_LIVIANO, estado: 'COMPLETADA' });
      ordenTrabajoUpdate.mockResolvedValue({
        ...MOCK_LIVIANO,
        estado: 'COMPLETADA',
      });
      equipmentFindUnique.mockResolvedValue(CAMIONETA);

      await service.update(
        'orden_liv',
        { estado: 'COMPLETADA', lecturaMantencion: 31_000 },
        MOCK_MANTENEDOR,
      );

      expect(queryRaw).toHaveBeenCalled();
      expect(recordCreate).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    });

    it('un liviano sin kilometraje no gasta un número de servicio', async () => {
      ordenTrabajoFindUnique.mockResolvedValue(MOCK_LIVIANO);
      ordenTrabajoUpdate.mockResolvedValue({
        ...MOCK_LIVIANO,
        estado: 'COMPLETADA',
      });
      equipmentFindUnique.mockResolvedValue({
        ...CAMIONETA,
        currentMileage: null,
      });

      await service.update(
        'orden_liv',
        { estado: 'COMPLETADA' },
        MOCK_MANTENEDOR,
      );

      expect(recordCreate).not.toHaveBeenCalled();
      expect(ordenTrabajoUpdate).toHaveBeenCalled();
    });

    it('pauta OT closed via update with zero ticked tasks creates records for its plan tasks with the reading', async () => {
      ordenTrabajoFindUnique.mockResolvedValue({
        ...MOCK_PREVENTIVA,
        estado: 'EN_PROCESO',
      });
      ordenTrabajoUpdate.mockResolvedValue({
        ...MOCK_PREVENTIVA,
        estado: 'COMPLETADA',
      });
      planItemFindMany.mockResolvedValue([
        { id: 'item_a', description: 'Cambio de aceite', kind: 'LUBRICANTE' },
        { id: 'item_b', description: 'Cambio de filtro', kind: 'FILTRO' },
      ]);

      await service.update(
        'orden_prev',
        { estado: 'COMPLETADA', lecturaMantencion: 240 },
        MOCK_MANTENEDOR,
      );

      const registro = (
        planItemId: string,
        description: string,
        kind: string,
      ) => ({
        equipmentId: 'eq_flota_1',
        planItemId,
        cycle: 1,
        milestone: 250,
        description,
        kind,
        counterAt: 240,
        doneById: MOCK_MANTENEDOR.id,
        doneByName: MOCK_MANTENEDOR.name,
        ordenId: 'orden_prev',
      });
      expect(planItemFindMany).toHaveBeenCalledWith({
        where: { id: { in: ['item_a', 'item_b'] } },
        select: { id: true, description: true, kind: true },
      });
      expect(recordCreateMany).toHaveBeenCalledWith({
        data: [
          registro('item_a', 'Cambio de aceite', 'LUBRICANTE'),
          registro('item_b', 'Cambio de filtro', 'FILTRO'),
        ],
        skipDuplicates: true,
      });
      expect(ultimaLlamada(recordUpdateMany).data.counterAt).toBe(240);
      // Las marcas del hito también quedan ligadas a la orden que lo cerró.
      expect(ultimaLlamada(recordUpdateMany).data.ordenId).toBe('orden_prev');
      // Las tareas quedan como estaban: solo el hito se da por hecho.
      expect(tareaOTUpdate).not.toHaveBeenCalled();
    });

    it('una orden corriente completada no escribe ancla', async () => {
      ordenTrabajoFindUnique.mockResolvedValue({
        ...MOCK_ORDEN,
        estado: 'EN_PROCESO',
      });
      ordenTrabajoUpdate.mockResolvedValue({
        ...MOCK_ORDEN,
        estado: 'COMPLETADA',
      });

      await service.update(
        'orden_1',
        { estado: 'COMPLETADA', lecturaMantencion: 100 },
        MOCK_MANTENEDOR,
      );

      expect(recordCreate).not.toHaveBeenCalled();
      expect(recordUpdateMany).not.toHaveBeenCalled();
    });
  });

  describe('completedAt (fecha de cierre de la orden)', () => {
    beforeEach(() => {
      userFindMany.mockResolvedValue([MOCK_MANTENEDOR]);
    });

    const datosDelUpdate = () =>
      (
        ordenTrabajoUpdate.mock.calls as unknown as Array<
          [{ data: Record<string, unknown> }]
        >
      ).map(([args]) => args.data);

    it('PATCH al completar la escribe una sola vez', async () => {
      ordenTrabajoFindUnique.mockResolvedValue({
        ...MOCK_ORDEN,
        estado: 'EN_PROCESO',
      });
      ordenTrabajoUpdate.mockResolvedValue({
        ...MOCK_ORDEN,
        estado: 'COMPLETADA',
      });

      await service.update(
        'orden_1',
        { estado: 'COMPLETADA' },
        MOCK_MANTENEDOR,
      );

      const datos = datosDelUpdate();
      expect(datos).toHaveLength(1);
      expect(datos[0].completedAt).toBeInstanceOf(Date);
    });

    it('PATCH sin cruce (reintento de un cierre, o editar el título de una completada) no la toca', async () => {
      const completadaYa = { ...MOCK_ORDEN, estado: 'COMPLETADA' };
      ordenTrabajoFindUnique.mockResolvedValue(completadaYa);
      ordenTrabajoUpdate.mockResolvedValue(completadaYa);

      await service.update(
        'orden_1',
        { estado: 'COMPLETADA' },
        MOCK_MANTENEDOR,
      );
      await service.update(
        'orden_1',
        { titulo: 'Frenos (corregido)', prioridad: 'ALTA' },
        MOCK_MANTENEDOR,
      );

      for (const data of datosDelUpdate()) {
        expect(data).not.toHaveProperty('completedAt');
      }
    });

    it('si la orden sale de COMPLETADA vuelve a nulo', async () => {
      ordenTrabajoFindUnique.mockResolvedValue({
        ...MOCK_ORDEN,
        estado: 'COMPLETADA',
      });
      ordenTrabajoUpdate.mockResolvedValue({
        ...MOCK_ORDEN,
        estado: 'EN_PROCESO',
      });

      await service.update(
        'orden_1',
        { estado: 'EN_PROCESO' },
        MOCK_MANTENEDOR,
      );

      expect(datosDelUpdate()[0].completedAt).toBeNull();
    });

    it('«Finalizar tarea» la escribe una sola vez', async () => {
      const intervencionId = '7f1c2a3b-4d5e-4f60-8a71-9b8c7d6e5f42';
      const abierta = { ...MOCK_ORDEN, estado: 'EN_PROCESO' };
      ordenTrabajoFindUnique.mockResolvedValue(abierta);
      ordenTrabajoUpdate.mockResolvedValue({
        ...abierta,
        estado: 'COMPLETADA',
      });
      intervencionCreate.mockResolvedValue({
        id: intervencionId,
        ordenId: 'orden_1',
        tipo: 'CORRECTIVA',
        detalle: 'Cambio de balatas',
        horasHombre: null,
        horometro: null,
        fotoKey: null,
        fotos: [],
        soloLectura: false,
        fecha: new Date('2026-11-30T12:00:00.000Z'),
        realizadaPorId: MOCK_MANTENEDOR.id,
        insumos: [],
      });
      userFindMany.mockResolvedValue([MOCK_MANTENEDOR]);

      await service.finalizar(
        'orden_1',
        {
          id: intervencionId,
          tipo: 'CORRECTIVA',
          detalle: 'Cambio de balatas',
        },
        MOCK_MANTENEDOR,
      );

      const conCierre = datosDelUpdate().filter((d) => 'completedAt' in d);
      expect(conCierre).toHaveLength(1);
      expect(conCierre[0].completedAt).toBeInstanceOf(Date);
    });
  });

  describe('orden PREVENTIVA hecha a mano (sin hito de la pauta)', () => {
    /** Lo que crea la bitácora del taller: PREVENTIVA, sin hito ni tareas. */
    const MANUAL = {
      ...MOCK_ORDEN,
      id: 'orden_man',
      equipoId: 'SEM 01',
      asignadoAId: null,
      titulo: 'MANTENCION PREVENTIVA',
      estado: 'EN_PROCESO',
      tipo: 'PREVENTIVA',
      origen: 'PREVENTIVO',
      origenDetalle: null,
      tareas: [],
      // Creada después del último cambio (ver `ANCLA_250`).
      createdAt: new Date('2026-11-20T12:00:00.000Z'),
    };
    const SEM01 = {
      id: 'eq_sem01',
      internalCode: 'SEM 01',
      equipmentClass: 'HEAVY',
      controlUnit: 'HOURS',
      currentHourmeter: 2_600,
      currentMileage: null,
    };
    const CAMIONETA = {
      id: 'eq_liv',
      internalCode: 'CM-010',
      equipmentClass: 'LIGHT',
      controlUnit: 'KM',
      currentHourmeter: null,
      currentMileage: 31_500,
    };
    const item = (
      id: string,
      position: number,
      description: string,
      milestones: number[],
    ) => ({
      id,
      planId: 'plan_sem01',
      position,
      kind: 'LUBRICANTE',
      description,
      quantity: null,
      unit: null,
      partNumber: null,
      inventoryItemId: null,
      milestones,
    });
    /** Pauta de 250/500/750/1.000 h: el aceite en todos, el filtro en 500 y 1.000. */
    const PAUTA_SEM01 = {
      id: 'plan_sem01',
      equipmentId: 'eq_sem01',
      milestones: [250, 500, 750, 1000],
      initialMilestone: null,
      alertBefore: 50,
      items: [
        item('item_1', 0, 'Cambio de aceite', [250, 500, 750, 1000]),
        item('item_2', 1, 'Cambio de filtro', [500, 1000]),
      ],
    };
    type Registro = {
      equipmentId: string;
      milestone: number;
      cycle: number;
      counterAt: number;
      doneAt: Date;
      ordenId: string | null;
    };
    /** El último cambio real: la de 250 h de la vuelta 3, a las 2.480 h. */
    const ANCLA_250: Registro = {
      equipmentId: 'eq_sem01',
      milestone: 250,
      cycle: 3,
      counterAt: 2_480,
      doneAt: new Date('2026-11-01T12:00:00.000Z'),
      ordenId: null,
    };
    const ABIERTAS = { in: ['PENDIENTE', 'ASIGNADA', 'EN_PROCESO'] };

    /**
     * Los registros con contador del equipo; el mock respeta el `NOT` con que
     * se excluye un hito y vuelta (la «mantención anterior» de la validación).
     */
    const conRegistros = (registros: Registro[]) =>
      recordFindMany.mockImplementation(
        (args: { where: { NOT?: { cycle: number; milestone?: number } } }) => {
          const excluir = args.where.NOT;
          return Promise.resolve(
            registros.filter(
              (r) =>
                !excluir ||
                !(
                  r.cycle === excluir.cycle &&
                  (excluir.milestone === undefined ||
                    r.milestone === excluir.milestone)
                ),
            ),
          );
        },
      );

    /** `equipoId` es el código interno: la búsqueda por id no encuentra nada. */
    const conEquipo = (equipo: {
      id: string;
      internalCode: string;
      currentHourmeter: number | null;
    }) =>
      equipmentFindUnique.mockImplementation(
        (args: { where: { id?: string; internalCode?: string } }) =>
          Promise.resolve(
            args.where.id === equipo.id ||
              args.where.internalCode === equipo.internalCode
              ? equipo
              : null,
          ),
      );

    /** Una orden de la pauta abierta del equipo (la tarjeta del aviso). */
    const delAviso = (id: string, cycle: number, milestone: number) => ({
      id,
      pautaCycle: cycle,
      pautaMilestone: milestone,
      origenDetalle: `Pauta: ${milestone.toLocaleString('es-CL')} h · ciclo ${cycle}`,
    });

    /** Las otras órdenes que el cierre puede leer (la que escribió el ancla). */
    let otras: Record<string, Record<string, unknown>> = {};
    const porId = (o: Record<string, unknown>) =>
      ordenTrabajoFindUnique.mockImplementation(
        (args: { where: { id: string } }) =>
          Promise.resolve(
            args.where.id === o.id ? o : (otras[args.where.id] ?? null),
          ),
      );
    /** Una orden que ya se completó, con su fecha de cierre (`updatedAt`). */
    const completada = (
      cerradaEl: string,
      extra: Record<string, unknown> = {},
    ) => ({
      estado: 'COMPLETADA',
      origen: 'PREVENTIVO',
      origenDetalle: 'Pauta: 500 h · ciclo 3',
      createdAt: new Date('2026-11-01T12:00:00.000Z'),
      updatedAt: new Date(cerradaEl),
      completedAt: new Date(cerradaEl),
      ...extra,
    });

    /** Cierra la orden por PATCH. Por defecto el mantenedor la declara como
     * la mantención de la pauta (`isScheduledService: true`). */
    const cerrar = (
      o: Record<string, unknown>,
      lecturaMantencion?: number,
      // `null`: el campo no viaja (cliente viejo o cierre encolado offline).
      isScheduledService: boolean | null = true,
    ) => {
      porId(o);
      ordenTrabajoUpdate.mockImplementation(
        (args: { data: Record<string, unknown> }) =>
          Promise.resolve({ ...o, ...args.data }),
      );
      return service.update(
        o.id as string,
        {
          estado: 'COMPLETADA',
          ...(lecturaMantencion != null ? { lecturaMantencion } : {}),
          ...(isScheduledService !== null ? { isScheduledService } : {}),
        },
        MOCK_MANTENEDOR,
      );
    };

    const registro = (
      planItemId: string,
      description: string,
      cycle: number,
      milestone: number,
      counterAt: number,
    ) => ({
      equipmentId: 'eq_sem01',
      planItemId,
      cycle,
      milestone,
      description,
      kind: 'LUBRICANTE',
      counterAt,
      doneById: MOCK_MANTENEDOR.id,
      doneByName: MOCK_MANTENEDOR.name,
      ordenId: 'orden_man',
    });

    /** La cancelación de una orden del aviso reemplazada por la manual. */
    const cancelacion = (
      id: string,
      origenDetalle: string,
      titulo = 'MANTENCION PREVENTIVA',
    ) => ({
      where: { id, estado: ABIERTAS },
      data: {
        estado: 'CANCELADA',
        origenDetalle: `${origenDetalle} — Cancelada: la mantención se registró con la orden «${titulo}»`,
      },
    });

    beforeEach(() => {
      userFindMany.mockResolvedValue([MOCK_MANTENEDOR]);
      conEquipo(SEM01);
      planFindUnique.mockResolvedValue(PAUTA_SEM01);
      conRegistros([ANCLA_250]);
      // Sin órdenes del aviso abiertas.
      ordenTrabajoFindMany.mockResolvedValue([]);
      otras = {};
    });

    it('sin orden de pauta abierta cuenta como el próximo hito de la pizarra y le deja el hito a la orden', async () => {
      await cerrar(MANUAL, 2_590);

      // Desde la de 250 h de la vuelta 3, la próxima es la de 500 h: sus dos
      // operaciones quedan hechas con la lectura del cierre.
      expect(recordCreateMany).toHaveBeenCalledWith({
        data: [
          registro('item_1', 'Cambio de aceite', 3, 500, 2_590),
          registro('item_2', 'Cambio de filtro', 3, 500, 2_590),
        ],
        skipDuplicates: true,
      });
      expect(recordUpdateMany).toHaveBeenCalledWith({
        where: {
          equipmentId: { in: ['eq_sem01', 'SEM 01'] },
          planItemId: { not: null },
          cycle: 3,
          milestone: 500,
        },
        data: expect.objectContaining({
          counterAt: 2_590,
          ordenId: 'orden_man',
        }) as unknown,
      });
      // La orden queda como una de la pauta («Editar último cambio», ancla).
      expect(ordenTrabajoUpdate).toHaveBeenCalledWith({
        where: { id: 'orden_man' },
        data: { pautaCycle: 3, pautaMilestone: 500 },
      });
      // Busca TODAS las órdenes de la pauta abiertas, por id y por código,
      // también las anteriores al hito estructurado.
      expect(ordenTrabajoFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: { not: 'orden_man' },
            equipoId: { in: ['eq_sem01', 'SEM 01'] },
            origen: 'PREVENTIVO',
            estado: ABIERTAS,
            OR: [
              { pautaCycle: { not: null }, pautaMilestone: { not: null } },
              { origenDetalle: { startsWith: 'Pauta: ' } },
            ],
          },
        }),
      );
      expect(ordenTrabajoUpdateMany).not.toHaveBeenCalled();
      expect(emit).toHaveBeenCalledWith(
        DOMAIN_EVENTS.ORDEN_COMPLETED,
        expect.objectContaining({ ordenId: 'orden_man' }),
      );
    });

    it('sin lectura usa la actual del equipo, igual que una orden de pauta', async () => {
      await cerrar(MANUAL);

      expect(recordCreateMany).toHaveBeenCalledWith({
        data: [
          registro('item_1', 'Cambio de aceite', 3, 500, 2_600),
          registro('item_2', 'Cambio de filtro', 3, 500, 2_600),
        ],
        skipDuplicates: true,
      });
    });

    it('sin último cambio (estimado) el hito sale de la lectura de la mantención, no del horómetro de hoy', async () => {
      conRegistros([]);

      // 2.480 h → la de 500 h de la vuelta 3; con el horómetro de hoy
      // (2.600 h) habría sido la de 750 h.
      await cerrar(MANUAL, 2_480);

      expect(recordCreateMany).toHaveBeenCalledWith({
        data: [
          registro('item_1', 'Cambio de aceite', 3, 500, 2_480),
          registro('item_2', 'Cambio de filtro', 3, 500, 2_480),
        ],
        skipDuplicates: true,
      });
      expect(ordenTrabajoUpdate).toHaveBeenCalledWith({
        where: { id: 'orden_man' },
        data: { pautaCycle: 3, pautaMilestone: 500 },
      });
    });

    it('tras el último hito del ciclo cuenta la primera de la vuelta siguiente', async () => {
      conEquipo({ ...SEM01, currentHourmeter: 3_800 });
      conRegistros([
        { ...ANCLA_250, milestone: 1000, cycle: 3, counterAt: 3_480 },
      ]);

      await cerrar(MANUAL, 3_720);

      expect(recordCreateMany).toHaveBeenCalledWith({
        data: [registro('item_1', 'Cambio de aceite', 4, 250, 3_720)],
        skipDuplicates: true,
      });
      expect(ordenTrabajoUpdate).toHaveBeenCalledWith({
        where: { id: 'orden_man' },
        data: { pautaCycle: 4, pautaMilestone: 250 },
      });
    });

    it('con la orden de pauta abierta del próximo hito usa ese hito y la cancela apuntando a la manual', async () => {
      ordenTrabajoFindMany.mockResolvedValue([delAviso('orden_aviso', 3, 500)]);

      await cerrar(MANUAL, 2_590);

      expect(recordCreateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: [
            registro('item_1', 'Cambio de aceite', 3, 500, 2_590),
            registro('item_2', 'Cambio de filtro', 3, 500, 2_590),
          ],
        }),
      );
      // Condicionada a seguir abierta: un reintento no la vuelve a tocar.
      expect(ordenTrabajoUpdateMany).toHaveBeenCalledWith(
        cancelacion('orden_aviso', 'Pauta: 500 h · ciclo 3'),
      );
    });

    it('una orden de pauta abierta MÁS ADELANTE que el próximo hito no hace saltar hitos (se cancela igual)', async () => {
      ordenTrabajoFindMany.mockResolvedValue([delAviso('orden_aviso', 3, 750)]);

      await cerrar(MANUAL, 2_590);

      // Desde la de 250 h toca la de 500 h, no la de 750 h de la orden.
      expect(ordenTrabajoUpdate).toHaveBeenCalledWith({
        where: { id: 'orden_man' },
        data: { pautaCycle: 3, pautaMilestone: 500 },
      });
      expect(ordenTrabajoUpdateMany).toHaveBeenCalledWith(
        cancelacion('orden_aviso', 'Pauta: 750 h · ciclo 3'),
      );
    });

    it('una orden de pauta abierta que quedó atrás del último cambio se cancela, pero cuenta el próximo hito', async () => {
      ordenTrabajoFindMany.mockResolvedValue([
        delAviso('orden_vieja', 2, 1000),
      ]);

      await cerrar(MANUAL, 2_590);

      expect(ordenTrabajoUpdate).toHaveBeenCalledWith({
        where: { id: 'orden_man' },
        data: { pautaCycle: 3, pautaMilestone: 500 },
      });
      expect(ordenTrabajoUpdateMany).toHaveBeenCalledWith(
        cancelacion('orden_vieja', 'Pauta: 1.000 h · ciclo 2'),
      );
    });

    it('B: con la orden de pauta a medio marcar DESPUÉS de crear la manual completa ese hito y la cancela', async () => {
      // La de 500 h del aviso tiene su aceite marcado después de crear la
      // manual: ese registro es hoy el último cambio, pero su orden sigue
      // abierta (no cerró la mantención) — no frena a la manual.
      conRegistros([
        {
          ...ANCLA_250,
          milestone: 500,
          counterAt: 2_550,
          doneAt: new Date('2026-11-25T12:00:00.000Z'),
          ordenId: 'orden_aviso',
        },
        ANCLA_250,
      ]);
      otras = {
        orden_aviso: {
          ...completada('2026-11-25T12:00:00.000Z'),
          estado: 'EN_PROCESO',
        },
      };
      ordenTrabajoFindMany.mockResolvedValue([delAviso('orden_aviso', 3, 500)]);

      await cerrar(MANUAL, 2_590);

      // Contada desde ese último cambio la próxima sería la de 750 h: la
      // orden completa el hito que ya estaba empezado.
      expect(recordCreateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: [
            registro('item_1', 'Cambio de aceite', 3, 500, 2_590),
            registro('item_2', 'Cambio de filtro', 3, 500, 2_590),
          ],
        }),
      );
      expect(ordenTrabajoUpdate).toHaveBeenCalledWith({
        where: { id: 'orden_man' },
        data: { pautaCycle: 3, pautaMilestone: 500 },
      });
      expect(ordenTrabajoUpdateMany).toHaveBeenCalledWith(
        cancelacion('orden_aviso', 'Pauta: 500 h · ciclo 3'),
      );
    });

    it('cancela TODAS las órdenes de la pauta abiertas, también las anteriores al hito estructurado', async () => {
      ordenTrabajoFindMany.mockResolvedValue([
        delAviso('orden_aviso', 3, 500),
        {
          id: 'orden_antigua',
          pautaCycle: null,
          pautaMilestone: null,
          origenDetalle: 'Pauta: 250 h · ciclo 3',
        },
      ]);

      await cerrar(MANUAL, 2_590);

      expect(ordenTrabajoUpdateMany).toHaveBeenCalledTimes(2);
      expect(ordenTrabajoUpdateMany).toHaveBeenCalledWith(
        cancelacion('orden_aviso', 'Pauta: 500 h · ciclo 3'),
      );
      expect(ordenTrabajoUpdateMany).toHaveBeenCalledWith(
        cancelacion('orden_antigua', 'Pauta: 250 h · ciclo 3'),
      );
    });

    it('si OTRA orden cerró el último cambio después de crear la manual no la cuenta otra vez ni cancela nada', async () => {
      // El admin finalizó la de 500 h del aviso cuando la manual ya existía:
      // contar la manual como la de 750 h haría saltar la pizarra a 1.000 h.
      conRegistros([
        {
          ...ANCLA_250,
          milestone: 500,
          counterAt: 2_550,
          doneAt: new Date('2026-11-25T12:00:00.000Z'),
          ordenId: 'orden_aviso',
        },
      ]);
      otras = { orden_aviso: completada('2026-11-25T12:00:00.000Z') };
      ordenTrabajoFindMany.mockResolvedValue([delAviso('orden_otra', 3, 750)]);

      await cerrar(MANUAL, 2_590);

      expect(recordCreateMany).not.toHaveBeenCalled();
      expect(recordUpdateMany).not.toHaveBeenCalled();
      expect(ordenTrabajoUpdateMany).not.toHaveBeenCalled();
      // Solo la escritura del cierre: sin hito para la manual.
      expect(ordenTrabajoUpdate).toHaveBeenCalledTimes(1);
      expect(ordenTrabajoUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ estado: 'COMPLETADA' }) as unknown,
        }),
      );
    });

    it('dos manuales del mismo trabajo: la segunda no vuelve a contar lo que cerró la primera', async () => {
      conRegistros([
        {
          ...ANCLA_250,
          milestone: 500,
          counterAt: 2_550,
          doneAt: new Date('2026-11-25T12:00:00.000Z'),
          ordenId: 'orden_man_1',
        },
      ]);
      otras = {
        orden_man_1: completada('2026-11-25T12:00:00.000Z', {
          origenDetalle: null,
        }),
      };

      await cerrar(MANUAL, 2_590);

      expect(recordCreateMany).not.toHaveBeenCalled();
      expect(ordenTrabajoUpdate).toHaveBeenCalledTimes(1);
    });

    it('A: una marca de la grilla en el hito del último cambio después de crear la manual no la frena', async () => {
      // Alguien completó en la grilla una operación olvidada de la de 250 h:
      // su `doneAt` es posterior a la manual, pero no la cerró una orden.
      conRegistros([
        { ...ANCLA_250, doneAt: new Date('2026-11-25T12:00:00.000Z') },
      ]);

      await cerrar(MANUAL, 2_590);

      expect(recordCreateMany).toHaveBeenCalledWith({
        data: [
          registro('item_1', 'Cambio de aceite', 3, 500, 2_590),
          registro('item_2', 'Cambio de filtro', 3, 500, 2_590),
        ],
        skipDuplicates: true,
      });
    });

    it('A: «Editar último cambio» después de crear la manual no la frena si su orden cerró antes', async () => {
      // La corrección renueva el `doneAt` de los registros; la orden de esa
      // mantención se cerró antes de crear la manual.
      conRegistros([
        {
          ...ANCLA_250,
          doneAt: new Date('2026-11-25T12:00:00.000Z'),
          ordenId: 'orden_250',
        },
      ]);
      otras = { orden_250: completada('2026-11-10T15:00:00.000Z') };

      await cerrar(MANUAL, 2_590);

      expect(ordenTrabajoUpdate).toHaveBeenCalledWith({
        where: { id: 'orden_man' },
        data: { pautaCycle: 3, pautaMilestone: 500 },
      });
    });

    it('C: una mantención anterior cuenta por su creación, no por el mediodía UTC de su fecha', async () => {
      // Registrada el 19-11 con fecha del 20-11 (doneAt a las 12:00Z, después
      // de crear la manual) y editada el 26-11: se creó antes que la manual.
      const historica = {
        estado: 'COMPLETADA',
        origen: 'MANUAL',
        origenDetalle: 'Mantención anterior (registro histórico)',
        createdAt: new Date('2026-11-19T20:00:00.000Z'),
        updatedAt: new Date('2026-11-26T10:00:00.000Z'),
        completedAt: new Date('2026-11-19T20:00:00.000Z'),
      };
      conRegistros([
        {
          ...ANCLA_250,
          doneAt: new Date('2026-11-20T12:00:00.000Z'),
          ordenId: 'ot_hist',
        },
      ]);
      otras = { ot_hist: historica };

      await cerrar(MANUAL, 2_590);

      expect(recordCreateMany).toHaveBeenCalled();
    });

    it('C: una mantención anterior registrada DESPUÉS de crear la manual ya cuenta esa mantención', async () => {
      conRegistros([
        {
          ...ANCLA_250,
          milestone: 500,
          counterAt: 2_550,
          // Fecha declarada anterior a la manual: lo que manda es su creación.
          doneAt: new Date('2026-11-18T12:00:00.000Z'),
          ordenId: 'ot_hist',
        },
      ]);
      otras = {
        ot_hist: {
          estado: 'COMPLETADA',
          origen: 'MANUAL',
          origenDetalle: 'Mantención anterior (registro histórico)',
          createdAt: new Date('2026-11-21T09:00:00.000Z'),
          updatedAt: new Date('2026-11-21T09:00:00.000Z'),
          completedAt: new Date('2026-11-21T09:00:00.000Z'),
        },
      };

      await cerrar(MANUAL, 2_590);

      expect(recordCreateMany).not.toHaveBeenCalled();
    });

    it('no se puede completar por PATCH una orden CANCELADA (la del aviso que reemplazó una manual)', async () => {
      ordenTrabajoFindUnique.mockResolvedValue({
        ...MOCK_PREVENTIVA,
        estado: 'CANCELADA',
        origenDetalle:
          'Pauta: 250 h · ciclo 1 — Cancelada: la mantención se registró con la orden «MANTENCION PREVENTIVA»',
      });

      await expect(
        service.update(
          'orden_prev',
          { estado: 'COMPLETADA', lecturaMantencion: 240 },
          MOCK_MANTENEDOR,
        ),
      ).rejects.toThrow(
        new ConflictException(
          'La operación está cancelada: no se puede finalizar.',
        ),
      );
      expect(recordCreateMany).not.toHaveBeenCalled();
      expect(recordUpdateMany).not.toHaveBeenCalled();
      expect(ordenTrabajoUpdate).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    });

    it('escrituras posteriores al cierre de la orden del ancla (renombre del equipo, título, reintento) no frenan', async () => {
      // Su `updatedAt` es posterior a la manual (el renombre del código del
      // equipo o un título lo renuevan), pero se completó antes.
      conRegistros([{ ...ANCLA_250, ordenId: 'orden_250' }]);
      otras = {
        orden_250: completada('2026-11-10T15:00:00.000Z', {
          updatedAt: new Date('2026-11-28T09:00:00.000Z'),
        }),
      };

      await cerrar(MANUAL, 2_590);

      expect(ordenTrabajoUpdate).toHaveBeenCalledWith({
        where: { id: 'orden_man' },
        data: { pautaCycle: 3, pautaMilestone: 500 },
      });
    });

    it('una COMPLETADA sin fecha de cierre no frena', async () => {
      conRegistros([{ ...ANCLA_250, ordenId: 'orden_250' }]);
      otras = {
        orden_250: completada('2026-11-28T09:00:00.000Z', {
          completedAt: null,
        }),
      };

      await cerrar(MANUAL, 2_590);

      expect(recordCreateMany).toHaveBeenCalled();
    });

    it('la lectura no puede pasar la actual del equipo → 400 sin escribir nada', async () => {
      await expect(cerrar(MANUAL, 2_700)).rejects.toThrow(
        new BadRequestException(
          'La lectura de la mantención (2.700) no puede ser mayor que la lectura actual del equipo (2.600).',
        ),
      );
      expect(recordCreateMany).not.toHaveBeenCalled();
      expect(ordenTrabajoUpdate).not.toHaveBeenCalled();
      expect(ordenTrabajoUpdateMany).not.toHaveBeenCalled();
    });

    it('la lectura no puede quedar antes que el último cambio → 400', async () => {
      await expect(cerrar(MANUAL, 2_400)).rejects.toThrow(
        new BadRequestException(
          'La lectura de la mantención (2.400) no puede ser menor que la de la mantención anterior (2.480).',
        ),
      );
      expect(recordCreateMany).not.toHaveBeenCalled();
      expect(ordenTrabajoUpdateMany).not.toHaveBeenCalled();
    });

    it('la mantención anterior no cuenta los registros del propio hito (marcas de la orden de pauta)', async () => {
      // El último cambio es la de 500 h (marcada en la orden del aviso, antes
      // de crear la manual) a 2.550 h; la anterior, la de 250 h a 2.480 h.
      conRegistros([
        {
          ...ANCLA_250,
          milestone: 500,
          counterAt: 2_550,
          doneAt: new Date('2026-11-15T12:00:00.000Z'),
          ordenId: 'orden_aviso',
        },
        ANCLA_250,
      ]);
      ordenTrabajoFindMany.mockResolvedValue([delAviso('orden_aviso', 3, 500)]);

      // 2.500 < 2.550 de su propia marca, pero ≥ 2.480 de la anterior: vale.
      await cerrar(MANUAL, 2_500);

      expect(recordCreateMany).toHaveBeenCalled();
      const calls = recordFindMany.mock.calls as unknown as Array<
        [{ where: Record<string, unknown> }]
      >;
      expect(calls[calls.length - 1][0].where.NOT).toEqual({
        cycle: 3,
        milestone: 500,
      });
    });

    it('el reintento de un cierre ya aplicado no vuelve a escribir nada', async () => {
      const yaCerrada = {
        ...MANUAL,
        estado: 'COMPLETADA',
        pautaCycle: 3,
        pautaMilestone: 500,
      };
      ordenTrabajoFindUnique.mockResolvedValue(yaCerrada);
      ordenTrabajoUpdate.mockResolvedValue(yaCerrada);

      await service.update(
        'orden_man',
        {
          estado: 'COMPLETADA',
          lecturaMantencion: 2_590,
          isScheduledService: true,
        },
        MOCK_MANTENEDOR,
      );

      expect(recordCreateMany).not.toHaveBeenCalled();
      expect(recordUpdateMany).not.toHaveBeenCalled();
      expect(ordenTrabajoUpdateMany).not.toHaveBeenCalled();
    });

    it('«Finalizar tarea» (cierre atómico) también la cuenta como el próximo hito', async () => {
      const isScheduledService = true;
      const intervencionId = '7f1c2a3b-4d5e-4f60-8a71-9b8c7d6e5f41';
      ordenTrabajoFindUnique.mockResolvedValue(MANUAL);
      ordenTrabajoUpdate.mockImplementation(
        (args: { data: Record<string, unknown> }) =>
          Promise.resolve({ ...MANUAL, ...args.data }),
      );
      intervencionCreate.mockResolvedValue({
        id: intervencionId,
        ordenId: 'orden_man',
        tipo: 'PREVENTIVA',
        detalle: 'Mantención de 500 h',
        horasHombre: null,
        horometro: null,
        fotoKey: null,
        fotos: [],
        soloLectura: false,
        fecha: new Date('2026-11-30T12:00:00.000Z'),
        realizadaPorId: MOCK_MANTENEDOR.id,
        insumos: [],
      });

      await service.finalizar(
        'orden_man',
        {
          id: intervencionId,
          tipo: 'PREVENTIVA',
          detalle: 'Mantención de 500 h',
          lecturaMantencion: 2_590,
          equipmentStatus: 'OPERATIONAL',
          isScheduledService,
        },
        MOCK_MANTENEDOR,
      );

      expect(recordCreateMany).toHaveBeenCalledWith({
        data: [
          registro('item_1', 'Cambio de aceite', 3, 500, 2_590),
          registro('item_2', 'Cambio de filtro', 3, 500, 2_590),
        ],
        skipDuplicates: true,
      });
      expect(ordenTrabajoUpdate).toHaveBeenCalledWith({
        where: { id: 'orden_man' },
        data: { pautaCycle: 3, pautaMilestone: 500 },
      });
    });

    describe('sin declararla como la mantención de la pauta (isScheduledService)', () => {
      /** Nada del cierre manual: ni registros, ni hito, ni cancelaciones. */
      const expectComoAntes = () => {
        expect(recordCreateMany).not.toHaveBeenCalled();
        expect(recordUpdateMany).not.toHaveBeenCalled();
        expect(recordCreate).not.toHaveBeenCalled();
        expect(ordenTrabajoUpdateMany).not.toHaveBeenCalled();
        expect(ordenTrabajoFindMany).not.toHaveBeenCalled();
        expect(planFindUnique).not.toHaveBeenCalled();
        // Solo la escritura del cierre, sin hito para la orden.
        expect(ordenTrabajoUpdate).toHaveBeenCalledTimes(1);
        expect(ordenTrabajoUpdate).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ estado: 'COMPLETADA' }) as unknown,
          }),
        );
      };

      it.each([
        ['sin el campo (clientes viejos y cierres encolados offline)', null],
        ['en false (un «Chequeo general»)', false],
      ])('%s: un equipo con pauta queda como antes', async (_caso, flag) => {
        ordenTrabajoFindMany.mockResolvedValue([
          delAviso('orden_aviso', 3, 500),
        ]);

        await cerrar({ ...MANUAL, titulo: 'Chequeo general' }, 2_590, flag);

        expectComoAntes();
      });

      it('en false, un liviano en km sin pauta no escribe servicio', async () => {
        conEquipo(CAMIONETA);
        planFindUnique.mockResolvedValue(null);

        await cerrar(
          {
            ...MANUAL,
            equipoId: 'CM-010',
            titulo: 'Chequeo de sistema de refrigeracion',
          },
          31_000,
          false,
        );

        expectComoAntes();
      });

      it('sin el campo, la lectura no se valida (no hay ancla que mover)', async () => {
        // Mayor que la actual: con la declaración sería un 400.
        await expect(cerrar(MANUAL, 9_999, null)).resolves.toBeDefined();
        expectComoAntes();
      });

      it('«Finalizar tarea» sin el campo tampoco mueve la pizarra', async () => {
        const intervencionId = '7f1c2a3b-4d5e-4f60-8a71-9b8c7d6e5f43';
        porId(MANUAL);
        ordenTrabajoUpdate.mockImplementation(
          (args: { data: Record<string, unknown> }) =>
            Promise.resolve({ ...MANUAL, ...args.data }),
        );
        intervencionCreate.mockResolvedValue({
          id: intervencionId,
          ordenId: 'orden_man',
          tipo: 'PREVENTIVA',
          detalle: 'Chequeo general',
          horasHombre: null,
          horometro: null,
          fotoKey: null,
          fotos: [],
          soloLectura: false,
          fecha: new Date('2026-11-30T12:00:00.000Z'),
          realizadaPorId: MOCK_MANTENEDOR.id,
          insumos: [],
        });

        await service.finalizar(
          'orden_man',
          {
            id: intervencionId,
            tipo: 'PREVENTIVA',
            detalle: 'Chequeo general',
            lecturaMantencion: 2_590,
            equipmentStatus: 'OPERATIONAL',
          },
          MOCK_MANTENEDOR,
        );

        expectComoAntes();
      });

      it('una orden de la pauta cuenta siempre: el campo en false se ignora', async () => {
        porId({ ...MOCK_PREVENTIVA, equipoId: 'SEM 01', estado: 'EN_PROCESO' });
        ordenTrabajoUpdate.mockResolvedValue({
          ...MOCK_PREVENTIVA,
          estado: 'COMPLETADA',
        });
        planItemFindMany.mockResolvedValue([
          { id: 'item_a', description: 'Cambio de aceite', kind: 'LUBRICANTE' },
        ]);

        await service.update(
          'orden_prev',
          {
            estado: 'COMPLETADA',
            lecturaMantencion: 2_590,
            isScheduledService: false,
          },
          MOCK_MANTENEDOR,
        );

        expect(recordCreateMany).toHaveBeenCalled();
        expect(recordUpdateMany).toHaveBeenCalled();
      });

      it('en true sobre una CORRECTIVA se ignora (no se rechaza el cierre)', async () => {
        await cerrar(
          { ...MANUAL, tipo: 'CORRECTIVA', origen: 'MANUAL' },
          2_590,
          true,
        );

        expectComoAntes();
      });
    });

    it('una CORRECTIVA hecha a mano en un equipo con pauta no mueve el ancla', async () => {
      await cerrar({ ...MANUAL, tipo: 'CORRECTIVA', origen: 'MANUAL' }, 2_590);

      expect(recordCreateMany).not.toHaveBeenCalled();
      expect(recordUpdateMany).not.toHaveBeenCalled();
      expect(planFindUnique).not.toHaveBeenCalled();
    });

    it('un equipo sin pauta que no es un liviano en km queda como antes', async () => {
      planFindUnique.mockResolvedValue(null);

      await cerrar(MANUAL, 2_590);

      expect(recordCreateMany).not.toHaveBeenCalled();
      expect(recordCreate).not.toHaveBeenCalled();
      expect(ordenTrabajoUpdateMany).not.toHaveBeenCalled();
      expect(ordenTrabajoUpdate).toHaveBeenCalledTimes(1);
    });

    it('una orden de pauta anterior al hito estructurado («Pauta: …») no se toma por manual', async () => {
      await cerrar(
        { ...MANUAL, origenDetalle: 'Pauta: 500 h · ciclo 3' },
        2_590,
      );

      expect(recordCreateMany).not.toHaveBeenCalled();
      expect(ordenTrabajoUpdate).toHaveBeenCalledTimes(1);
    });

    it('eliminarla «ya hecha» sigue rechazándose: no es una orden que el sistema vuelva a crear', async () => {
      ordenTrabajoFindUnique.mockResolvedValue(MANUAL);

      await expect(
        service.remove(
          'orden_man',
          { yaHecha: true, lecturaMantencion: 2_590 },
          MOCK_MANTENEDOR,
        ),
      ).rejects.toThrow(BadRequestException);
      expect(ordenTrabajoDelete).not.toHaveBeenCalled();
      expect(recordCreateMany).not.toHaveBeenCalled();
    });

    describe('liviano en km sin pauta', () => {
      const MANUAL_LIVIANO = {
        ...MANUAL,
        equipoId: 'CM-010',
        titulo: 'Mantencion',
      };
      const SERVICIO_ANTERIOR: Registro = {
        equipmentId: 'eq_liv',
        milestone: 10_000,
        cycle: 2,
        counterAt: 30_500,
        doneAt: new Date('2026-10-01T12:00:00.000Z'),
        ordenId: null,
      };

      beforeEach(() => {
        conEquipo(CAMIONETA);
        planFindUnique.mockResolvedValue(null);
        conRegistros([]);
        recordCount.mockResolvedValue(2);
      });

      it('escribe el servicio (ancla) como la orden de servicio del liviano', async () => {
        await cerrar(MANUAL_LIVIANO, 31_000);

        expect(recordCreate).toHaveBeenCalledWith({
          data: {
            equipmentId: 'eq_liv',
            planItemId: null,
            kind: 'SERVICIO',
            milestone: 10_000,
            cycle: 3,
            description: 'Mantencion',
            counterAt: 31_000,
            doneById: MOCK_MANTENEDOR.id,
            doneByName: MOCK_MANTENEDOR.name,
            ordenId: 'orden_man',
          },
        });
        expect(ordenTrabajoUpdateMany).not.toHaveBeenCalled();
        // Un liviano sin pauta no tiene hito que dejarle a la orden.
        expect(ordenTrabajoUpdate).toHaveBeenCalledTimes(1);
      });

      it('cancela TODAS las órdenes de servicio abiertas del liviano', async () => {
        ordenTrabajoFindMany.mockResolvedValue([
          {
            id: 'orden_liv',
            origenDetalle: 'Livianos: mantención de 30.000 km',
          },
          {
            id: 'orden_liv2',
            origenDetalle: 'Livianos: mantención de 20.000 km',
          },
        ]);

        await cerrar(MANUAL_LIVIANO, 31_000);

        expect(ordenTrabajoFindMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: {
              id: { not: 'orden_man' },
              equipoId: { in: ['eq_liv', 'CM-010'] },
              origen: 'PREVENTIVO',
              estado: ABIERTAS,
              tipo: 'PREVENTIVA',
              origenDetalle: { startsWith: 'Livianos: ' },
            },
          }),
        );
        expect(recordCreate).toHaveBeenCalled();
        expect(ordenTrabajoUpdateMany).toHaveBeenCalledWith(
          cancelacion(
            'orden_liv',
            'Livianos: mantención de 30.000 km',
            'Mantencion',
          ),
        );
        expect(ordenTrabajoUpdateMany).toHaveBeenCalledWith(
          cancelacion(
            'orden_liv2',
            'Livianos: mantención de 20.000 km',
            'Mantencion',
          ),
        );
      });

      it('si OTRA orden cerró el último servicio después de crear la manual no escribe otro ni cancela', async () => {
        conRegistros([
          {
            ...SERVICIO_ANTERIOR,
            doneAt: new Date('2026-11-25T12:00:00.000Z'),
            ordenId: 'orden_liv',
          },
        ]);
        otras = {
          orden_liv: completada('2026-11-25T12:00:00.000Z', {
            origenDetalle: 'Livianos: mantención de 30.000 km',
          }),
        };
        ordenTrabajoFindMany.mockResolvedValue([
          {
            id: 'orden_liv2',
            origenDetalle: 'Livianos: mantención de 40.000 km',
          },
        ]);

        await cerrar(MANUAL_LIVIANO, 31_000);

        expect(recordCreate).not.toHaveBeenCalled();
        expect(ordenTrabajoUpdateMany).not.toHaveBeenCalled();
      });

      it('un servicio sin orden marcado después de crear la manual no la frena', async () => {
        conRegistros([
          {
            ...SERVICIO_ANTERIOR,
            doneAt: new Date('2026-11-25T12:00:00.000Z'),
          },
        ]);

        await cerrar(MANUAL_LIVIANO, 31_000);

        expect(recordCreate).toHaveBeenCalled();
      });

      it('el kilometraje no puede quedar antes que el servicio anterior → 400', async () => {
        conRegistros([SERVICIO_ANTERIOR]);

        await expect(cerrar(MANUAL_LIVIANO, 30_000)).rejects.toThrow(
          BadRequestException,
        );
        expect(recordCreate).not.toHaveBeenCalled();
        expect(ordenTrabajoUpdateMany).not.toHaveBeenCalled();
      });
    });
  });

  describe('finalizar (cierre atómico: intervención + orden en una transacción)', () => {
    const INTERVENCION_ID = '7f1c2a3b-4d5e-4f60-8a71-9b8c7d6e5f40';

    /** La OT que crea `checkLightServices` para un liviano sin pauta. */
    const LIVIANO = {
      ...MOCK_ORDEN,
      id: 'orden_liv',
      equipoId: 'eq_liv',
      asignadoAId: null,
      titulo: 'Mantención 30.000 km · CM-010',
      estado: 'EN_PROCESO',
      tipo: 'PREVENTIVA',
      origen: 'PREVENTIVO',
      origenDetalle: 'Livianos: mantención de 30.000 km',
    };
    const CAMIONETA = {
      id: 'eq_liv',
      equipmentClass: 'LIGHT',
      controlUnit: 'KM',
      currentHourmeter: null,
      currentMileage: 31_500,
    };
    const PAUTA = { ...MOCK_PREVENTIVA, estado: 'EN_PROCESO' };

    const fila = (
      ordenId: string,
      overrides: Record<string, unknown> = {},
    ) => ({
      id: INTERVENCION_ID,
      ordenId,
      tipo: 'PREVENTIVA',
      detalle: 'Cambio de aceite',
      horasHombre: 2,
      horometro: null,
      fotoKey: null,
      fotos: [],
      soloLectura: false,
      fecha: new Date('2026-11-24T12:00:00.000Z'),
      realizadaPorId: MOCK_MANTENEDOR.id,
      insumos: [],
      ...overrides,
    });

    const DTO = {
      id: INTERVENCION_ID,
      tipo: 'PREVENTIVA' as const,
      detalle: 'Cambio de aceite',
      horasHombre: 2,
    };

    /** Una orden que el cierre encuentra igual fuera y bajo el bloqueo. */
    const orden = (o: Record<string, unknown>) => {
      ordenTrabajoFindUnique.mockResolvedValue(o);
      ordenTrabajoUpdate.mockImplementation(
        (args: { data: Record<string, unknown> }) =>
          Promise.resolve({
            ...o,
            estado: args.data.estado,
            asignadoAId: args.data.asignadoAId ?? o.asignadoAId,
          }),
      );
      intervencionCreate.mockResolvedValue(fila(o.id as string));
    };

    /** Nada escrito: ni intervención, ni stock, ni orden, ni ancla, ni avisos. */
    const expectNadaEscrito = () => {
      expect(intervencionCreate).not.toHaveBeenCalled();
      expect(stockIssue).not.toHaveBeenCalled();
      expect(ordenTrabajoUpdate).not.toHaveBeenCalled();
      expect(recordCreate).not.toHaveBeenCalled();
      expect(recordCreateMany).not.toHaveBeenCalled();
      expect(recordUpdateMany).not.toHaveBeenCalled();
      expect(equipmentUpdate).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
      expect(emitPending).not.toHaveBeenCalled();
    };

    beforeEach(() => {
      userFindMany.mockResolvedValue([MOCK_MANTENEDOR]);
    });

    it('liviano: crea la intervención, completa la orden y escribe el servicio en la pizarra', async () => {
      orden(LIVIANO);
      equipmentFindUnique.mockResolvedValue(CAMIONETA);
      recordCount.mockResolvedValue(2);

      const result = await service.finalizar(
        'orden_liv',
        { ...DTO, lecturaMantencion: 31_000, equipmentStatus: 'OPERATIONAL' },
        MOCK_MANTENEDOR,
      );

      // La fila bloqueada: dos cierres simultáneos no cruzan los dos.
      expect(queryRaw).toHaveBeenCalled();
      expect(intervencionCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            id: INTERVENCION_ID,
            ordenId: 'orden_liv',
            createdById: MOCK_MANTENEDOR.id,
            realizadaPorId: MOCK_MANTENEDOR.id,
            detalle: 'Cambio de aceite',
          }) as unknown,
        }),
      );
      expect(recordCreate).toHaveBeenCalledWith({
        data: {
          equipmentId: 'eq_liv',
          planItemId: null,
          kind: 'SERVICIO',
          milestone: 10_000,
          cycle: 3,
          description: 'Mantención 30.000 km · CM-010',
          counterAt: 31_000,
          doneById: MOCK_MANTENEDOR.id,
          doneByName: MOCK_MANTENEDOR.name,
          ordenId: 'orden_liv',
        },
      });
      // Nadie asignado: queda como responsable quien la finalizó.
      expect(ordenTrabajoUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'orden_liv' },
          data: expect.objectContaining({
            estado: 'COMPLETADA',
            asignadoAId: MOCK_MANTENEDOR.id,
          }) as unknown,
        }),
      );
      expect(equipmentUpdate).toHaveBeenCalledWith({
        where: { id: 'eq_liv' },
        data: { status: 'OPERATIONAL' },
      });
      expect(emit).toHaveBeenCalledWith(DOMAIN_EVENTS.ORDEN_COMPLETED, {
        ordenId: 'orden_liv',
        equipoId: 'eq_liv',
        titulo: 'Mantención 30.000 km · CM-010',
      });
      expect(result.orden.estado).toBe('COMPLETADA');
      expect(result.orden.asignadoA).toEqual({
        id: MOCK_MANTENEDOR.id,
        nombre: MOCK_MANTENEDOR.name,
      });
      expect(result.intervencion).toEqual(
        expect.objectContaining({
          id: INTERVENCION_ID,
          ordenId: 'orden_liv',
          realizadaPor: MOCK_MANTENEDOR.name,
          fotoUrl: null,
          fecha: '2026-11-24T12:00:00.000Z',
        }),
      );
    });

    it('pauta: registra el hito con la lectura (ancla) y completa la orden', async () => {
      orden(PAUTA);
      planItemFindMany.mockResolvedValue([
        { id: 'item_a', description: 'Cambio de aceite', kind: 'LUBRICANTE' },
        { id: 'item_b', description: 'Cambio de filtro', kind: 'FILTRO' },
      ]);

      await service.finalizar(
        'orden_prev',
        { ...DTO, lecturaMantencion: 240 },
        MOCK_MANTENEDOR,
      );

      expect(recordCreateMany).toHaveBeenCalledWith(
        expect.objectContaining({ skipDuplicates: true }),
      );
      const calls = recordUpdateMany.mock.calls as unknown as Array<
        [{ where: Record<string, unknown>; data: Record<string, unknown> }]
      >;
      const { where, data } = calls[calls.length - 1][0];
      expect(where).toEqual({
        equipmentId: { in: ['eq_flota_1', 'CM-003'] },
        planItemId: { not: null },
        cycle: 1,
        milestone: 250,
      });
      expect(data.counterAt).toBe(240);
      expect(data.ordenId).toBe('orden_prev');
      expect(intervencionCreate).toHaveBeenCalledTimes(1);
      expect(ordenTrabajoUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ estado: 'COMPLETADA' }) as unknown,
        }),
      );
    });

    it('con insumos: descuenta stock en la MISMA transacción y avisa solo tras confirmar', async () => {
      orden({ ...MOCK_ORDEN, estado: 'EN_PROCESO' });
      stockIssue.mockResolvedValue({});

      await service.finalizar(
        'orden_1',
        {
          ...DTO,
          branchId: 'faena',
          insumos: [{ insumoId: 'item_1', cantidad: 2 }],
        },
        MOCK_MANTENEDOR,
      );

      expect(stockIssue).toHaveBeenCalledTimes(1);
      const [input, within] = stockIssue.mock.calls[0] as [
        Record<string, unknown>,
        { tx: unknown; events: unknown[] },
      ];
      expect(input).toEqual({
        itemId: 'item_1',
        branchId: 'faena',
        quantity: 2,
        reason: 'INTERVENTION',
        performedById: MOCK_MANTENEDOR.id,
        equipmentId: 'eq_flota_1',
        reference: 'orden_1',
      });
      expect(within.tx).toBeDefined();
      expect(emitPending).toHaveBeenCalledWith(within.events);
    });

    it('lectura inválida: 400 y NO escribe nada (ni intervención ni stock ni foto)', async () => {
      orden(LIVIANO);
      equipmentFindUnique.mockResolvedValue(CAMIONETA);
      recordFindMany.mockResolvedValue([
        {
          equipmentId: 'eq_liv',
          milestone: 10_000,
          cycle: 2,
          counterAt: 30_500,
          doneAt: new Date('2026-10-01T12:00:00.000Z'),
        },
      ]);

      await expect(
        service.finalizar(
          'orden_liv',
          {
            ...DTO,
            lecturaMantencion: 30_000,
            fotoKey: 'tmp/user_mantenedor/foto.jpg',
            branchId: 'faena',
            insumos: [{ insumoId: 'item_1', cantidad: 1 }],
          },
          MOCK_MANTENEDOR,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expectNadaEscrito();
      expect(claimTmp).not.toHaveBeenCalled();
    });

    it('reintento con el mismo id: devuelve lo ya hecho sin volver a escribir ni descontar', async () => {
      ordenTrabajoFindUnique.mockResolvedValue({
        ...LIVIANO,
        estado: 'COMPLETADA',
        asignadoAId: MOCK_MANTENEDOR.id,
      });
      intervencionFindUnique.mockResolvedValue({
        ...fila('orden_liv', {
          insumos: [{ id: 'ii_1', insumoId: 'item_1', cantidad: 2 }],
        }),
        createdById: MOCK_MANTENEDOR.id,
      });

      const result = await service.finalizar(
        'orden_liv',
        {
          ...DTO,
          lecturaMantencion: 31_000,
          branchId: 'faena',
          insumos: [{ insumoId: 'item_1', cantidad: 2 }],
        },
        MOCK_MANTENEDOR,
      );

      expect(result.orden.estado).toBe('COMPLETADA');
      expect(result.intervencion.id).toBe(INTERVENCION_ID);
      expect(result.intervencion.insumos).toEqual([
        { id: 'ii_1', insumoId: 'item_1', cantidad: 2 },
      ]);
      expect(queryRaw).not.toHaveBeenCalled();
      expectNadaEscrito();
    });

    it('id de intervención de otro usuario: 409 ID_CONFLICT', async () => {
      orden(LIVIANO);
      intervencionFindUnique.mockResolvedValue({
        ...fila('orden_liv'),
        createdById: 'otro_usuario',
      });

      await expect(
        service.finalizar('orden_liv', DTO, MOCK_MANTENEDOR),
      ).rejects.toMatchObject({
        status: 409,
        response: { code: ERROR_CODES.ID_CONFLICT },
      });
      expectNadaEscrito();
    });

    it('id de intervención ya usado en OTRA orden: 409 ID_CONFLICT', async () => {
      orden(LIVIANO);
      intervencionFindUnique.mockResolvedValue({
        ...fila('otra_orden'),
        createdById: MOCK_MANTENEDOR.id,
      });

      await expect(
        service.finalizar('orden_liv', DTO, MOCK_MANTENEDOR),
      ).rejects.toMatchObject({
        status: 409,
        response: { code: ERROR_CODES.ID_CONFLICT },
      });
      expectNadaEscrito();
    });

    it('orden ya finalizada (sin ser un reintento): 409 y no escribe nada', async () => {
      orden({ ...LIVIANO, estado: 'COMPLETADA' });

      await expect(
        service.finalizar('orden_liv', DTO, MOCK_MANTENEDOR),
      ).rejects.toThrow(
        new ConflictException('La operación ya está finalizada'),
      );
      expectNadaEscrito();
    });

    it('orden cancelada: 409 y no escribe nada', async () => {
      orden({ ...LIVIANO, estado: 'CANCELADA' });

      await expect(
        service.finalizar('orden_liv', DTO, MOCK_MANTENEDOR),
      ).rejects.toThrow(new ConflictException('La operación está cancelada'));
      expectNadaEscrito();
    });

    it('bajo el bloqueo otro cierre ya la completó: 409, sin intervención', async () => {
      // Fuera de la transacción se veía EN_PROCESO; bajo el bloqueo, otro
      // «Finalizar» (con otro id) ya la dejó COMPLETADA.
      orden(LIVIANO);
      ordenTrabajoFindUnique
        .mockResolvedValueOnce(LIVIANO)
        .mockResolvedValueOnce({ estado: 'COMPLETADA', asignadoAId: null });

      await expect(
        service.finalizar('orden_liv', DTO, MOCK_MANTENEDOR),
      ).rejects.toThrow(
        new ConflictException('La operación ya está finalizada'),
      );
      expectNadaEscrito();
    });

    it('dos envíos simultáneos del mismo cierre: el perdedor devuelve lo del ganador', async () => {
      orden(LIVIANO);
      ordenTrabajoFindUnique
        .mockResolvedValueOnce(LIVIANO)
        .mockResolvedValueOnce({ estado: 'COMPLETADA', asignadoAId: null })
        .mockResolvedValue({ ...LIVIANO, estado: 'COMPLETADA' });
      // Antes de empezar no existía; tras el 409 la relectura ve la del
      // ganador (mismo usuario, misma orden).
      intervencionFindUnique.mockResolvedValueOnce(null).mockResolvedValue({
        ...fila('orden_liv'),
        createdById: MOCK_MANTENEDOR.id,
      });

      const result = await service.finalizar('orden_liv', DTO, MOCK_MANTENEDOR);

      expect(result.orden.estado).toBe('COMPLETADA');
      expect(result.intervencion.id).toBe(INTERVENCION_ID);
      expectNadaEscrito();
    });

    it('intervención existente pero la orden NO quedó finalizada: 409, sin escribir', async () => {
      // El POST suelto de la intervención entró y el PATCH de la orden falló
      // (el bug original): no se puede responder «finalizada».
      orden(LIVIANO);
      intervencionFindUnique.mockResolvedValue({
        ...fila('orden_liv'),
        createdById: MOCK_MANTENEDOR.id,
      });

      await expect(
        service.finalizar('orden_liv', DTO, MOCK_MANTENEDOR),
      ).rejects.toThrow(
        new ConflictException(
          'Esa intervención ya existe pero la operación no quedó finalizada; vuelve a finalizarla',
        ),
      );
      expect(queryRaw).not.toHaveBeenCalled();
      expectNadaEscrito();
    });

    it('la transacción del cierre lleva timeout propio (varios insumos + ancla)', async () => {
      const spy = jest.fn((...[fn]: [(tx: unknown) => unknown, unknown?]) =>
        fn({
          ordenTrabajo: {
            findUnique: ordenTrabajoFindUnique,
            update: ordenTrabajoUpdate,
          },
          hallazgo: { updateMany: hallazgoUpdateMany },
          equipment: {
            findUnique: equipmentFindUnique,
            update: equipmentUpdate,
          },
          intervencion: { create: intervencionCreate },
          $queryRaw: queryRaw,
        }),
      );
      const prisma = (
        service as unknown as { prisma: { $transaction: unknown } }
      ).prisma;
      prisma.$transaction = spy;
      orden({ ...MOCK_ORDEN, estado: 'EN_PROCESO' });

      await service.finalizar('orden_1', DTO, MOCK_MANTENEDOR);

      expect(spy.mock.calls[0][1]).toEqual({ maxWait: 5_000, timeout: 15_000 });
    });

    it('stock insuficiente: el 409 revierte todo, la foto se suelta y no hay avisos', async () => {
      orden({ ...MOCK_ORDEN, estado: 'EN_PROCESO' });
      stockIssue.mockRejectedValue(
        new ConflictException('Stock insuficiente en la bodega'),
      );

      await expect(
        service.finalizar(
          'orden_1',
          {
            ...DTO,
            fotoKey: 'tmp/user_mantenedor/foto.jpg',
            branchId: 'faena',
            insumos: [{ insumoId: 'item_1', cantidad: 99 }],
          },
          MOCK_MANTENEDOR,
        ),
      ).rejects.toThrow('Stock insuficiente en la bodega');

      // La intervención se intentó DENTRO de la transacción que se revierte;
      // la orden no llegó a escribirse.
      expect(ordenTrabajoUpdate).not.toHaveBeenCalled();
      expect(recordCreate).not.toHaveBeenCalled();
      expect(discard).toHaveBeenCalledWith(
        'claimed/tmp/user_mantenedor/foto.jpg',
      );
      expect(emit).not.toHaveBeenCalled();
      expect(emitPending).not.toHaveBeenCalled();
    });

    it('con 3 fotoKeys crea 3 IntervencionFoto en orden y responde 3 fotoUrls', async () => {
      orden({ ...MOCK_ORDEN, estado: 'EN_PROCESO' });
      intervencionCreate.mockImplementation(
        (args: { data: { fotos?: { create: { key: string }[] } } }) =>
          Promise.resolve(
            fila('orden_1', {
              fotos: (args.data.fotos?.create ?? []).map((f) => ({
                key: f.key,
              })),
            }),
          ),
      );

      const result = await service.finalizar(
        'orden_1',
        {
          ...DTO,
          fotoKeys: [
            'tmp/user_mantenedor/a.jpg',
            'tmp/user_mantenedor/b.jpg',
            'tmp/user_mantenedor/c.jpg',
          ],
        },
        MOCK_MANTENEDOR,
      );

      const [args] = intervencionCreate.mock.calls[0] as [
        { data: Record<string, unknown> },
      ];
      expect(args.data.fotos).toEqual({
        create: [
          { key: 'claimed/tmp/user_mantenedor/a.jpg', orden: 0 },
          { key: 'claimed/tmp/user_mantenedor/b.jpg', orden: 1 },
          { key: 'claimed/tmp/user_mantenedor/c.jpg', orden: 2 },
        ],
      });
      expect(result.intervencion.fotoUrls).toEqual([
        'https://signed/claimed/tmp/user_mantenedor/a.jpg',
        'https://signed/claimed/tmp/user_mantenedor/b.jpg',
        'https://signed/claimed/tmp/user_mantenedor/c.jpg',
      ]);
      expect(result.intervencion.fotoUrl).toBe(
        'https://signed/claimed/tmp/user_mantenedor/a.jpg',
      );
    });

    it('stock insuficiente con 3 fotos: no escribe nada y suelta las 3 reclamadas', async () => {
      orden({ ...MOCK_ORDEN, estado: 'EN_PROCESO' });
      stockIssue.mockRejectedValue(
        new ConflictException('Stock insuficiente en la bodega'),
      );

      await expect(
        service.finalizar(
          'orden_1',
          {
            ...DTO,
            fotoKeys: [
              'tmp/user_mantenedor/a.jpg',
              'tmp/user_mantenedor/b.jpg',
              'tmp/user_mantenedor/c.jpg',
            ],
            branchId: 'faena',
            insumos: [{ insumoId: 'item_1', cantidad: 99 }],
          },
          MOCK_MANTENEDOR,
        ),
      ).rejects.toThrow('Stock insuficiente en la bodega');

      expect(ordenTrabajoUpdate).not.toHaveBeenCalled();
      expect(discard.mock.calls.map((c: unknown[]) => c[0])).toEqual([
        'claimed/tmp/user_mantenedor/a.jpg',
        'claimed/tmp/user_mantenedor/b.jpg',
        'claimed/tmp/user_mantenedor/c.jpg',
      ]);
    });

    it('reintento de un cierre con fotos: no reclama ni duplica fotos, devuelve las ya guardadas', async () => {
      ordenTrabajoFindUnique.mockResolvedValue({
        ...LIVIANO,
        estado: 'COMPLETADA',
        asignadoAId: MOCK_MANTENEDOR.id,
      });
      intervencionFindUnique.mockResolvedValue({
        ...fila('orden_liv', {
          fotoKey: 'intervencion-photo/a.jpg',
          fotos: [
            { key: 'intervencion-photo/a.jpg' },
            { key: 'intervencion-photo/b.jpg' },
          ],
        }),
        createdById: MOCK_MANTENEDOR.id,
      });

      const result = await service.finalizar(
        'orden_liv',
        {
          ...DTO,
          fotoKeys: ['tmp/user_mantenedor/a.jpg', 'tmp/user_mantenedor/b.jpg'],
        },
        MOCK_MANTENEDOR,
      );

      expect(claimTmp).not.toHaveBeenCalled();
      expect(discard).not.toHaveBeenCalled();
      expectNadaEscrito();
      expect(result.intervencion.fotoUrls).toEqual([
        'https://signed/intervencion-photo/a.jpg',
        'https://signed/intervencion-photo/b.jpg',
      ]);
    });

    it('insumos sin bodega: 400 antes de tocar nada', async () => {
      orden({ ...MOCK_ORDEN, estado: 'EN_PROCESO' });

      await expect(
        service.finalizar(
          'orden_1',
          { ...DTO, insumos: [{ insumoId: 'item_1', cantidad: 1 }] },
          MOCK_MANTENEDOR,
        ),
      ).rejects.toThrow(
        new BadRequestException(
          'Indica la bodega de la que salen los insumos.',
        ),
      );
      expectNadaEscrito();
      expect(queryRaw).not.toHaveBeenCalled();
    });

    it('cierra el hallazgo ligado en la misma transacción', async () => {
      orden({ ...MOCK_ORDEN, estado: 'EN_PROCESO', hallazgoId: 'hz_1' });

      await service.finalizar('orden_1', DTO, MOCK_MANTENEDOR);

      expect(hallazgoUpdateMany).toHaveBeenCalledWith({
        where: { id: 'hz_1', estado: 'EN_PROCESO' },
        data: { estado: 'CERRADO' },
      });
    });

    it('orden inexistente: 404', async () => {
      ordenTrabajoFindUnique.mockResolvedValue(null);

      await expect(
        service.finalizar('missing', DTO, MOCK_MANTENEDOR),
      ).rejects.toBeInstanceOf(NotFoundException);
      expectNadaEscrito();
    });
  });
});
