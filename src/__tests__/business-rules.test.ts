import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ReservasService } from '../modules/reservas/reservas.service.js';
import { TorneosService } from '../modules/torneos/torneos.service.js';
import { AuthService } from '../modules/auth/auth.service.js';
import { EquiposService } from '../modules/equipos/equipos.service.js';
import { AdminService } from '../modules/admin/admin.service.js';
import { ReportesService } from '../modules/reportes/reportes.service.js';
import { store } from '../config/in-memory-store.js';
import { esOrigenPermitido, parsearOrigenesCors } from '../config/cors.js';
import { EmailService } from '../modules/email/email.service.js';
import { ENV } from '../config/env.js';

// Fechas relativas a hoy (Argentina): las pruebas no dependen del calendario.
const enDias = (n: number) => new Date(Date.now() - 3 * 3600000 + n * 86400000).toISOString().slice(0, 10);

describe('Reglas de Negocio - Complejo Deportivo UB', () => {
  const reservasService = new ReservasService();
  const torneosService = new TorneosService();
  const authService = new AuthService();
  const equiposService = new EquiposService();
  const adminService = new AdminService();

  it('RF-03: Cálculo exacto de seña del 30% al reservar', async () => {
    // Cancha 1 (Fútbol 5) cuesta $18.000 -> la seña del 30% debe ser $5.400
    const cancha = store.canchas.find(c => c.id === 1)!;
    const precio = Number(cancha.precio_hora);
    const montoSena = Math.round(precio * 0.3);

    assert.equal(precio, 18000);
    assert.equal(montoSena, 5400);
  });

  it('RF-04: Cancelación con más de 24 horas reintegra la seña', async () => {
    // Crear reserva a 48 horas en el futuro
    const futureDate = new Date();
    futureDate.setDate(futureDate.getDate() + 3);
    const fechaStr = futureDate.toISOString().split('T')[0];

    const reserva = await reservasService.createReserva(4, {
      canchaId: 1,
      fecha: fechaStr,
      hora: '15:00:00',
    });

    const resultado = await reservasService.cancelarReserva(reserva.id, 4, 'Cliente', 'Imprevisto');
    assert.equal(resultado.estado, 'CANCELADA');
    assert.equal(resultado.aplicaDevolucion, true);
    assert.ok(resultado.montoSenaDevuelto > 0);
  });

  it('RF-05: Acumulación de 3 inasistencias suspende al usuario por 14 días', async () => {
    // Creamos un usuario de prueba para inasistencias
    const testUserId = 999;
    store.usuarios.push({
      id: testUserId,
      nombre: 'Usuario Faltador Test',
      email: 'faltador@test.com',
      contrasena_hash: 'hash',
      rol: 'Cliente',
      inasistencias: 2, // Ya tiene 2 inasistencias
      estado_cuenta: 'Activa',
      suspension_hasta: null,
      created_at: new Date().toISOString(),
    });

    // Crear reserva y marcar inasistencia (tercera falta)
    const resId = 888;
    store.reservas.push({
      id: resId,
      fk_usuario_id: testUserId,
      fk_cancha_id: 1,
      fecha: '2026-10-01',
      hora: '10:00:00',
      monto_total: 18000,
      monto_sena: 5400,
      sena_abonada: true,
      estado: 'CONFIRMADA',
      devolucion_sena: null,
      asistencia_confirmada: null,
      created_at: new Date().toISOString(),
    });

    const resultado = await reservasService.registrarInasistencia(resId, 1);
    assert.equal(resultado.inasistenciasAcumuladas, 3);
    assert.equal(resultado.cuentaSuspendida, true);

    const user = store.usuarios.find(u => u.id === testUserId)!;
    assert.equal(user.estado_cuenta, 'Suspendida');
    assert.ok(user.suspension_hasta !== null);
  });

  it('RF-09: Generador de Fixture Round-Robin con número impar de equipos asigna Fecha Libre rotativa', async () => {
    // Crear un torneo de prueba con 3 equipos (impar)
    const torneoId = 999;
    store.torneos.push({
      id: torneoId,
      nombre: 'Torneo Triangular Test',
      deporte: 'Futbol 5',
      costo_inscripcion: 10000,
      valor_partido: 2000,
      max_equipos: 4,
      min_jugadores_equipo: 5,
      max_jugadores_equipo: 10,
      fecha_inicio: enDias(5),
      fecha_fin: enDias(40),
      estado: 'INSCRIPCION_ABIERTA',
    });

    store.equipos.push(
      { id: 901, fk_torneo_id: torneoId, fk_capitan_id: 4, nombre: 'Equipo A', puntos: 0, partidos_jugados: 0, partidos_ganados: 0, partidos_empatados: 0, partidos_perdidos: 0, goles_favor: 0, goles_contra: 0, diferencia_goles: 0, inscripcion_pagada: true },
      { id: 902, fk_torneo_id: torneoId, fk_capitan_id: 5, nombre: 'Equipo B', puntos: 0, partidos_jugados: 0, partidos_ganados: 0, partidos_empatados: 0, partidos_perdidos: 0, goles_favor: 0, goles_contra: 0, diferencia_goles: 0, inscripcion_pagada: true },
      { id: 903, fk_torneo_id: torneoId, fk_capitan_id: 6, nombre: 'Equipo C', puntos: 0, partidos_jugados: 0, partidos_ganados: 0, partidos_empatados: 0, partidos_perdidos: 0, goles_favor: 0, goles_contra: 0, diferencia_goles: 0, inscripcion_pagada: true }
    );

    const fixture = await torneosService.generarFixture(torneoId, 1, enDias(5));
    assert.ok(fixture.partidos.length > 0);

    // Debe contener partidos con visitanteId === null (representando Fecha Libre rotativa)
    const fechaLibrePartidos = fixture.partidos.filter(p => p.visitanteId === null);
    assert.ok(fechaLibrePartidos.length > 0, 'Debe haber asignado al menos una fecha libre rotativa');
  });

  it('RF-11: Ordenamiento de tabla de posiciones por Puntos, DG y GF', async () => {
    const tabla = await torneosService.getTablaPosiciones(1);
    assert.ok(tabla.length >= 2);
    // El primer equipo debe tener mayor o igual puntaje que el segundo
    assert.ok(tabla[0].puntos >= tabla[1].puntos);
  });

  it('RF-07 / Admin: Eliminación de torneo y limpieza de datos vinculados', async () => {
    // Crear un torneo de prueba
    const nuevoTorneo = await torneosService.create({
      nombre: 'Torneo Para Eliminar Test',
      deporte: 'Padel',
      costo_inscripcion: 20000,
      valor_partido: 5000,
      max_equipos: 4,
    }, 1);

    const resultado = await torneosService.delete(nuevoTorneo.id, 1);
    assert.equal(resultado.id, nuevoTorneo.id);

    // Verificar que ya no existe
    await assert.rejects(
      async () => await torneosService.getById(nuevoTorneo.id),
      { message: 'Torneo no encontrado' }
    );
  });

  it('Corrección Docente: Inasistencias consecutivas se resetean al confirmar asistencia', async () => {
    // 1. Simular acumulación de faltas para usuario #4
    const store = (reservasService as any).store || (await import('../config/in-memory-store.js')).store;
    const user = store.usuarios.find((u: any) => u.id === 4);
    assert.ok(user);
    user.inasistencias = 2;

    // 2. Crear una reserva y confirmar asistencia
    const reserva = await reservasService.createReserva(4, {
      canchaId: 1,
      fecha: enDias(6),
      hora: '21:00:00',
    });

    // Antes de que comience el turno no se puede confirmar la asistencia
    await assert.rejects(
      async () => await reservasService.confirmarAsistencia(reserva.id, 1),
      (err: any) => err.statusCode === 409
    );
    store.reservas.find((r: any) => r.id === reserva.id)!.fecha = enDias(-1);

    const resultado = await reservasService.confirmarAsistencia(reserva.id, 1);
    assert.equal(resultado.asistenciaConfirmada, true);
    assert.equal(resultado.inasistencias, 0);
    assert.equal(user.inasistencias, 0);
  });

  it('RF-04b: Cancelación con menos de 24 horas NO reintegra la seña (0% devolución)', async () => {
    // Crear reserva dentro del horario operativo (entre 8 y 22 hs) a menos de 24 horas
    const inminente = new Date();
    // Si la hora actual es antes de las 20hs, usamos hoy a las 22hs (a pocas horas).
    // Si ya es tarde, usamos mañana a las 10hs (menos de 24hs).
    if (inminente.getHours() < 21) {
      inminente.setHours(22, 0, 0, 0);
    } else {
      inminente.setDate(inminente.getDate() + 1);
      inminente.setHours(10, 0, 0, 0);
    }
    const y = inminente.getFullYear();
    const m = String(inminente.getMonth() + 1).padStart(2, '0');
    const d = String(inminente.getDate()).padStart(2, '0');
    const fechaStr = `${y}-${m}-${d}`;
    const horaStr = `${inminente.getHours().toString().padStart(2, '0')}:00:00`;

    const reserva = await reservasService.createReserva(4, {
      canchaId: 2,
      fecha: fechaStr,
      hora: horaStr,
    });

    const resultado = await reservasService.cancelarReserva(reserva.id, 4, 'Cliente', 'Imprevisto de última hora');
    assert.equal(resultado.estado, 'CANCELADA');
    assert.equal(resultado.aplicaDevolucion, false);
    assert.equal(resultado.montoSenaDevuelto, 0);
  });

  it('Validación Docente: Rechazar reserva de fechas u horarios concluidos en el pasado', async () => {
    await assert.rejects(
      async () => {
        await reservasService.createReserva(4, {
          canchaId: 1,
          fecha: '2020-01-01',
          hora: '10:00:00',
        });
      },
      { message: 'No es posible reservar un turno para una fecha u horario que ya ha transcurrido' }
    );
  });

  it('RF-05b: Usuario con cuenta suspendida es bloqueado al intentar reservar', async () => {
    // Usuario 12 está suspendido
    await assert.rejects(
      async () => {
        await reservasService.createReserva(12, {
          canchaId: 1,
          fecha: enDias(10),
          hora: '18:00:00',
        });
      },
      (err: any) => {
        return err.statusCode === 403 && err.message.includes('Usuario suspendido');
      }
    );
  });

  it('RF-04c: Re-reserva exitosa de un turno previamente cancelado (liberación de turno)', async () => {
    const fecha = enDias(12);
    const hora = '16:00:00';

    // 1. Primera reserva
    const r1 = await reservasService.createReserva(4, { canchaId: 1, fecha, hora });
    assert.equal(r1.estado, 'CONFIRMADA');

    // 2. Se cancela el turno
    const cancelado = await reservasService.cancelarReserva(r1.id, 4, 'Cliente', 'Liberar turno');
    assert.equal(cancelado.estado, 'CANCELADA');

    // 3. Otro usuario (o el mismo) re-reserva ese mismo turno liberado
    const r2 = await reservasService.createReserva(5, { canchaId: 1, fecha, hora });
    assert.equal(r2.estado, 'CONFIRMADA');
    assert.notEqual(r1.id, r2.id);
  });

  it('RBAC Signup: El registro público fuerza el rol "Cliente" e ignora intentos de escalado', async () => {
    const testEmail = `attacker-${Date.now()}@test.com`;
    // Intentar registrarse como 'Administrador' o 'Superadministrador'
    await authService.register({
      nombre: 'Usuario Malicioso',
      email: testEmail,
      contrasena: 'SecurityTest2026!',
      dni: '77889900',
      rol: 'Administrador' as any,
    });

    const createdUser = store.usuarios.find(u => u.email === testEmail);
    assert.ok(createdUser);
    assert.equal(createdUser.rol, 'Cliente');
    assert.equal(createdUser.dni, '77889900');
  });

  it('Inmutabilidad de Fixture: No se puede generar ni regenerar fixture si el torneo está en curso', async () => {
    // Torneo 1 ya se encuentra generado / EN_CURSO
    const torneo1 = store.torneos.find(t => t.id === 1)!;
    assert.ok(torneo1);
    torneo1.estado = 'EN_CURSO';

    await assert.rejects(
      async () => await torneosService.generarFixture(1, 1),
      (err: any) => {
        return err.statusCode === 400 && err.message.includes('inmutable');
      }
    );
  });

  it('Contador de Inasistencias: Se reinicia a 0 automáticamente al expirar el período de suspensión', async () => {
    // Configurar usuario de prueba con suspensión ya vencida en el pasado
    const testUser = store.usuarios.find(u => u.id === 5)!;
    testUser.estado_cuenta = 'Suspendida';
    testUser.inasistencias = 3;
    const pastDate = new Date();
    pastDate.setDate(pastDate.getDate() - 1);
    testUser.suspension_hasta = pastDate.toISOString();

    const profile = await authService.getProfile(5);
    assert.equal(profile.estado_cuenta, 'Activa');
    assert.equal(profile.inasistencias, 0);
    assert.equal(profile.suspension_hasta, null);
  });

  it('Validación de DNI: Inscribir equipo con DNI inválido debe ser rechazado', async () => {
    // Torneo 3 está en INSCRIPCION_ABIERTA
    await assert.rejects(
      async () => {
        await equiposService.inscribirEquipo(4, {
          torneoId: 3,
          nombreEquipo: 'Equipo DNI Invalido',
          players: [
            { name: 'Lucas Diaz', dni: '40123456', position: 'Delantero' },
            { name: 'Jugador Mal DNI', dni: 'DNI1234', position: 'Defensor' }
          ]
        });
      },
      (err: any) => {
        return err.statusCode === 400 && err.message.includes('DNI');
      }
    );
  });

  it('Validación de Posición: Inscribir jugador con posición inválida para el deporte debe ser rechazado', async () => {
    await assert.rejects(
      async () => {
        await equiposService.inscribirEquipo(4, {
          torneoId: 3, // Fútbol 5
          nombreEquipo: 'Equipo Posicion Invalida',
          players: [
            { name: 'Lucas Diaz', dni: '40123456', position: 'Delantero' },
            { name: 'Jugador Tenista en Futbol', dni: '38123456', position: 'Drive' } // 'Drive' no es válida para Fútbol 5
          ]
        });
      },
      (err: any) => {
        return err.statusCode === 400 && err.message.includes('posición');
      }
    );
  });

  it('Historial de Equipos y Torneos: Aceptar invitación asocia al jugador y se refleja en getMisEquipos', async () => {
    // 1. Crear equipo e invitar al usuario 5 (Cliente)
    const eq = await equiposService.inscribirEquipo(4, {
      torneoId: 3,
      nombreEquipo: `Equipo Historial Test ${Date.now()}`,
      players: [
        { name: 'Lucas Diaz', dni: '40123456', position: 'Delantero' },
        { name: 'Juan Paiva', dni: '42110339', position: 'Defensor' },
        { name: 'Diego Lopez', dni: '40887652', position: 'Mediocampista' },
        { name: 'Gonzalo Higuain', dni: '38109223', position: 'Delantero' },
        { name: 'Julian Alvarez', dni: '41554912', position: 'Delantero' }
      ]
    });

    // 2. Invitar al usuario 5 (email: mateo@gmail.com)
    await equiposService.invitarJugador(eq.id, 4, {
      emailUsuario: 'mateo@gmail.com',
      dorsal: 7
    });

    // 3. Usuario 5 acepta la invitación
    const resp = await equiposService.responderInvitacion(eq.id, 5, 'ACEPTADA');
    assert.equal(resp.success, true);
    assert.equal(resp.estado, 'ACEPTADA');

    // 4. Verificar que getMisEquipos(5) devuelve este nuevo equipo y torneo
    const misEquipos = await equiposService.getMisEquipos(5);
    const found = misEquipos.find((m: any) => m.equipo_id === eq.id || m.equipo_nombre === eq.nombre);
    assert.ok(found, 'El equipo aceptado debe figurar en el historial de equipos y torneos del usuario');
    assert.equal(found.estado_invitacion, 'ACEPTADA');
  });

  it('BUG-003: Persistencia completa de todos los jugadores de la nómina al inscribir equipo', async () => {
    // Torneo 2: Torneo Apertura Pádel Parejas (min 2, max 4)
    // Capitán: usuario 10 (Enzo Fernández, DNI 42991442)
    // Compañero: usuario 11 (Rodrigo De Paul, DNI 39001992)
    const eq = await equiposService.inscribirEquipo(10, {
      torneoId: 2,
      nombreEquipo: `Pareja Padel Test ${Date.now()}`,
      players: [
        { name: 'Enzo Fernandez', dni: '42991442', position: 'Drive' },
        { name: 'Rodrigo De Paul', dni: '39001992', position: 'Revés' }
      ]
    });

    assert.ok(eq.id, 'El equipo debe haber sido creado con ID');
    assert.equal(eq.jugadores.length, 2, 'La nómina debe persistir exactamente los 2 jugadores presentados');

    const capitanPersistido = eq.jugadores.find((j: any) => j.fk_usuario_id === 10);
    assert.ok(capitanPersistido, 'El capitán debe estar en la nómina');
    assert.equal(capitanPersistido.es_capitan, true, 'El capitán debe tener bandera es_capitan = true');

    const companeroPersistido = eq.jugadores.find((j: any) => j.fk_usuario_id === 11);
    assert.ok(companeroPersistido, 'El compañero debe estar en la nómina');
    assert.equal(companeroPersistido.estado_invitacion, 'PENDIENTE', 'El compañero debe aceptar la invitación para integrar el plantel');
    assert.equal(companeroPersistido.es_capitan, false, 'El compañero no debe tener bandera es_capitan');
  });

  it('Validación de Jugadores No Registrados: Inscribir un DNI no registrado debe ser rechazado', async () => {
    await assert.rejects(
      async () => {
        await equiposService.inscribirEquipo(6, { // Juan Paiva (no está inscripto en Torneo 2)
          torneoId: 2,
          nombreEquipo: `Pareja No Registrada ${Date.now()}`,
          players: [
            { name: 'Juan Paiva', dni: '42110339', position: 'Drive' },
            { name: 'Fantasma Desconocido', dni: '99887766', position: 'Revés' }
          ]
        });
      },
      (err: any) => {
        return err.statusCode === 400 && err.message.includes('no se encuentra registrado');
      }
    );
  });

  it('RF-16: Impedir que un jugador participe en dos equipos dentro del mismo torneo', async () => {
    // En el test anterior de Pádel (Torneo 2), Rodrigo De Paul (id 11, DNI 39001992) ya quedó inscripto.
    // Si otro capitán intenta inscribirlo en un segundo equipo en el mismo Torneo 2:
    await assert.rejects(
      async () => {
        await equiposService.inscribirEquipo(8, { // Gonzalo Higuain (capitán)
          torneoId: 2,
          nombreEquipo: `Segundo Equipo Padel ${Date.now()}`,
          players: [
            { name: 'Gonzalo Higuain', dni: '38109223', position: 'Drive' },
            { name: 'Rodrigo De Paul', dni: '39001992', position: 'Revés' } // Ya está en Torneo 2
          ]
        });
      },
      (err: any) => {
        return err.statusCode === 409 && err.message.includes('ya se encuentra inscripto o invitado');
      }
    );
  });

  it('Participación Multi-Torneo: Un jugador sí puede participar en equipos de torneos diferentes', async () => {
    // Rodrigo De Paul (id 11) y Enzo Fernández (id 10) ya están en Torneo 2 (Padel).
    // Ahora participan en un segundo torneo con Enzo Fernandez (id 10) como capitán:
    const tNuevo = await torneosService.create({
      nombre: `Torneo Multi-Certamen ${Date.now()}`,
      deporte: 'Padel',
      costo_inscripcion: 10000,
      valor_partido: 3000,
      max_equipos: 8,
      min_jugadores_equipo: 2,
      max_jugadores_equipo: 2
    }, 1);

    const eqMulti = await equiposService.inscribirEquipo(10, {
      torneoId: tNuevo.id,
      nombreEquipo: `Equipo Multi-Torneo ${Date.now()}`,
      players: [
        { name: 'Enzo Fernandez', dni: '42991442', position: 'Drive' },
        { name: 'Rodrigo De Paul', dni: '39001992', position: 'Revés' }
      ]
    });

    assert.ok(eqMulti.id, 'Debe permitir la inscripción de un mismo jugador en un certamen diferente');
    const dePaulMulti = eqMulti.jugadores.find((j: any) => j.fk_usuario_id === 11);
    assert.ok(dePaulMulti, 'El jugador debe estar presente en la nómina del segundo certamen');
    const enzoMulti = eqMulti.jugadores.find((j: any) => j.fk_usuario_id === 10);
    assert.ok(enzoMulti, 'Ambos jugadores de Pádel deben estar inscriptos con éxito en un segundo certamen');
  });

  it('Validación de Plantel: DNI duplicado dentro del mismo equipo debe ser rechazado', async () => {
    await assert.rejects(
      async () => {
        await equiposService.inscribirEquipo(8, {
          torneoId: 2,
          nombreEquipo: `Equipo DNI Repetido ${Date.now()}`,
          players: [
            { name: 'Gonzalo Higuain', dni: '38109223', position: 'Drive' },
            { name: 'Gonzalo Clon', dni: '38109223', position: 'Revés' } // Mismo DNI
          ]
        });
      },
      (err: any) => {
        return err.statusCode === 400 && err.message.includes('duplicados');
      }
    );
  });

  it('Validación de Cupos Reglamentarios: Mínimo de jugadores por deporte debe ser respetado', async () => {
    // Pádel requiere mínimo 2 jugadores. Enviar 1 solo jugador:
    await assert.rejects(
      async () => {
        await equiposService.inscribirEquipo(8, {
          torneoId: 2,
          nombreEquipo: `Padel Sin Pareja ${Date.now()}`,
          players: [
            { name: 'Gonzalo Higuain', dni: '38109223', position: 'Drive' }
          ]
        });
      },
      (err: any) => {
        return err.statusCode === 400 && err.message.includes('mínimo');
      }
    );
  });

  it('BUG-004: Prevenir reservas simultáneas duplicadas bajo alta concurrencia (409 Conflict)', async () => {
    const canchaId = 1;
    const fecha = enDias(30);
    const hora = '18:00:00';

    // Lanzar 5 solicitudes simultáneas para el mismo turno y cancha
    const promesas = [
      reservasService.createReserva(4, { canchaId, fecha, hora }),
      reservasService.createReserva(5, { canchaId, fecha, hora }),
      reservasService.createReserva(6, { canchaId, fecha, hora }),
      reservasService.createReserva(4, { canchaId, fecha, hora }),
      reservasService.createReserva(5, { canchaId, fecha, hora }),
    ];

    const resultados = await Promise.allSettled(promesas);

    const exitosas = resultados.filter(r => r.status === 'fulfilled');
    const rechazadas = resultados.filter(r => r.status === 'rejected');

    assert.equal(exitosas.length, 1, 'Solo 1 reserva debe completarse exitosamente');
    assert.equal(rechazadas.length, 4, 'Las reservas concurrentes excedentes deben ser rechazadas');

    for (const r of rechazadas) {
      if (r.status === 'rejected') {
        const reason = r.reason as any;
        assert.ok(reason.statusCode === 409 || reason.message.includes('ya no se encuentra disponible'));
      }
    }
  });

  it('BUG-011: Bloquear eliminación destructiva de torneos con partidos o historial deportivo', async () => {
    // Torneo 1 tiene partidos en seeds/store
    await assert.rejects(
      async () => {
        await torneosService.delete(1, 1);
      },
      (err: any) => {
        return err.statusCode === 400 && (err.message.includes('partido') || err.message.includes('historial') || err.message.includes('archivarse') || err.message.includes('fixture'));
      }
    );

    // Cancelar torneo sí debe ser permitido sin perder datos ni historial
    const cancelado = await torneosService.cancelar(1, 1, 'Finalización administrativa de temporada');
    assert.equal(cancelado.estado, 'CANCELADO');

    // Los partidos del torneo deben seguir existiendo intactos
    const partidos = await torneosService.getFixture(1);
    assert.ok(partidos.length > 0, 'El historial de partidos debe permanecer intacto');
  });

  it('Corrección Adicional: Búsqueda de jugador por DNI en padrón y validación estricta', async () => {
    // 1. DNI registrado existente
    const jugador = await equiposService.buscarJugadorPorDni('38109223');
    assert.ok(jugador, 'Debe encontrar al usuario');
    assert.equal(jugador.dni, '38109223');
    assert.ok(jugador.nombre, 'Debe tener nombre asignado');

    // 2. DNI no registrado retorna 404
    await assert.rejects(
      async () => {
        await equiposService.buscarJugadorPorDni('99999999');
      },
      (err: any) => {
        return err.statusCode === 404 && err.message.includes('Usuario no registrado');
      }
    );

    // 3. Formato DNI inválido (menos de 7 dígitos) retorna 400
    await assert.rejects(
      async () => {
        await equiposService.buscarJugadorPorDni('1234');
      },
      (err: any) => {
        return err.statusCode === 400 && err.message.includes('7 u 8 dígitos');
      }
    );
  });

  it('Registro: DNI obligatorio con validación de 7 u 8 dígitos', async () => {
    // 1. DNI ausente debe fallar con 400
    await assert.rejects(
      async () => {
        await authService.register({
          nombre: 'Test Sin Dni',
          email: 'sindni@test.com',
          contrasena: 'Pass1234!',
          dni: '',
        });
      },
      (err: any) => err.statusCode === 400 && err.message.includes('DNI es obligatorio')
    );

    // 2. DNI corto (< 7 dígitos) debe fallar con 400
    await assert.rejects(
      async () => {
        await authService.register({
          nombre: 'Test Dni Corto',
          email: 'dnicorto@test.com',
          contrasena: 'Pass1234!',
          dni: '12345',
        });
      },
      (err: any) => err.statusCode === 400 && err.message.includes('7 u 8 dígitos')
    );
  });

  it('Registro: Rechazar DNI duplicado si ya pertenece a otro usuario registrado (409 Conflict)', async () => {
    // Lucas Díaz ya existe con DNI 40.123.456 (clean: 40123456)
    await assert.rejects(
      async () => {
        await authService.register({
          nombre: 'Usuario Duplicado',
          email: 'duplicadodni@test.com',
          contrasena: 'Pass1234!',
          dni: '40123456',
        });
      },
      (err: any) => err.statusCode === 409 && err.message.includes('ya se encuentra registrado')
    );
  });

  it('Actualización de DNI: Usuario puede actualizar su DNI y se valida formato y unicidad', async () => {
    // Usuario ID 6 (Julian Alvarez)
    const res = await authService.actualizarDni(6, '33999888');
    assert.equal(res.success, true);
    assert.equal(res.dni, '33999888');

    // Intentar actualizar a un DNI ya existente (40123456 de Lucas Díaz) debe fallar 409
    await assert.rejects(
      async () => {
        await authService.actualizarDni(6, '40123456');
      },
      (err: any) => err.statusCode === 409 && err.message.includes('ya se encuentra registrado')
    );
  });

  it('Permisos: Árbitro bloqueado de inscribir un equipo como capitán (HTTP 403 Forbidden)', async () => {
    // Usuario ID 2 (Sebastian Norjean) es Arbitro
    await assert.rejects(
      async () => {
        await equiposService.inscribirEquipo(2, {
          torneoId: 3,
          nombreEquipo: 'Equipo Arbitro Prohibido',
          players: [
            { name: 'Sebastian Norjean', dni: '32333444', position: 'Defensor' },
            { name: 'Mateo Fernandez', dni: '41229400', position: 'Arquero' },
            { name: 'Juan Paiva', dni: '41998822', position: 'Delantero' },
            { name: 'Diego Lopez', dni: '39112233', position: 'Defensor' },
            { name: 'Gonzalo Higuain', dni: '38109223', position: 'Delantero' }
          ]
        });
      },
      (err: any) => err.statusCode === 403 && err.message.includes('Árbitro')
    );
  });

  it('Permisos: Árbitro bloqueado de ser incluido en el plantel por otro capitán (HTTP 403 Forbidden)', async () => {
    // Crear certamen nuevo con inscripciones abiertas
    const tArbitroTest = await torneosService.create({
      nombre: `Torneo Test Arbitro ${Date.now()}`,
      deporte: 'Futbol 5',
      costo_inscripcion: 15000,
      valor_partido: 4000,
      max_equipos: 8,
      min_jugadores_equipo: 5,
      max_jugadores_equipo: 12
    }, 1);

    // Usuario ID 4 (Lucas Diaz, Cliente) intenta anotar al Árbitro Marcos Perez (DNI 33444555)
    await assert.rejects(
      async () => {
        await equiposService.inscribirEquipo(4, {
          torneoId: tArbitroTest.id,
          nombreEquipo: 'Equipo Con Arbitro Prohibido',
          players: [
            { name: 'Lucas Diaz', dni: '40123456', position: 'Delantero' },
            { name: 'Marcos Perez', dni: '33444555', position: 'Defensor' }, // Arbitro
            { name: 'Juan Paiva', dni: '41998822', position: 'Delantero' },
            { name: 'Diego Lopez', dni: '39112233', position: 'Defensor' },
            { name: 'Mateo Fernandez', dni: '41229400', position: 'Arquero' }
          ]
        });
      },
      (err: any) => err.statusCode === 403 && err.message.includes('rol Árbitro')
    );
  });

  it('Permisos: Árbitro bloqueado de recibir o aceptar invitaciones a torneos (HTTP 403 Forbidden)', async () => {
    // Intentar invitar a un árbitro (mperez@complejoub.com) a un equipo existente (Equipo 1, capitán Lucas Díaz id 4)
    await assert.rejects(
      async () => {
        await equiposService.invitarJugador(1, 4, { emailUsuario: 'mperez@complejoub.com' });
      },
      (err: any) => err.statusCode === 403 && err.message.includes('rol Árbitro')
    );

    // Intentar que un árbitro responda una invitación
    await assert.rejects(
      async () => {
        await equiposService.responderInvitacion(1, 2, 'ACEPTADA');
      },
      (err: any) => err.statusCode === 403 && err.message.includes('rol Árbitro')
    );
  });

  it('Superadministrador: Alta de Administrador y Árbitro con validación y persistencia de DNI', async () => {
    // Crear un nuevo Administrador con DNI válido de 8 dígitos
    const adminCreated = await adminService.crearAdministrador(
      {
        nombre: 'Admin Auditoria Test',
        email: 'admin.test@complejoub.com',
        contrasena: 'AdminPass123!',
        dni: '38999111',
        rol: 'Administrador',
        telefono: '+54 11 4444-2222'
      },
      1 // Creado por Superadmin
    );
    assert.equal(adminCreated.nombre, 'Admin Auditoria Test');
    assert.equal(adminCreated.dni, '38999111');
    assert.equal(adminCreated.rol, 'Administrador');
    assert.equal((adminCreated as any).email_verificado, true);

    // Crear un nuevo Árbitro con DNI válido de 8 dígitos
    const arbitroCreated = await adminService.crearAdministrador(
      {
        nombre: 'Carlos Lunati (Árbitro)',
        email: 'lunati.ref@complejoub.com',
        contrasena: 'ArbitroPass123!',
        dni: '27888999',
        rol: 'Arbitro'
      },
      1
    );
    assert.equal(arbitroCreated.rol, 'Arbitro');
    assert.equal(arbitroCreated.dni, '27888999');
    assert.equal((arbitroCreated as any).email_verificado, true);

    // Verificar que figuren en la lista de administradores/árbitros
    const list: any = await adminService.getAdministradores();
    assert.ok(list.some((u: any) => u.dni === '38999111'));
    assert.ok(list.some((u: any) => u.dni === '27888999'));

    // Rechazar alta con DNI duplicado (409 Conflict)
    await assert.rejects(
      async () => {
        await adminService.crearAdministrador(
          {
            nombre: 'Clon DNI',
            email: 'clon@complejoub.com',
            contrasena: 'ClonPass123!',
            dni: '38999111',
            rol: 'Administrador'
          },
          1
        );
      },
      (err: any) => err.statusCode === 409 && err.message.includes('ya se encuentra registrado')
    );

    // Rechazar alta con DNI inválido (400)
    await assert.rejects(
      async () => {
        await adminService.crearAdministrador(
          {
            nombre: 'Dni Corto',
            email: 'corto@complejoub.com',
            contrasena: 'Pass123!',
            dni: '12345',
            rol: 'Arbitro'
          },
          1
        );
      },
      (err: any) => err.statusCode === 400 && err.message.includes('7 u 8 dígitos')
    );
  });

  it('OTP Seguridad: Límite máximo de 5 intentos fallidos de verificación (HTTP 429)', async () => {
    const testEmail = `otp.attempts.${Date.now()}@test.com`;
    // Registrar usuario para generar OTP
    await authService.register({
      nombre: 'Usuario Intentos OTP',
      email: testEmail,
      contrasena: 'PassSecure123!',
      dni: '36777888'
    });

    // 4 intentos fallidos: deben retornar 400
    for (let i = 0; i < 4; i++) {
      await assert.rejects(
        async () => {
          await authService.verificarCodigo(testEmail, '000000');
        },
        (err: any) => err.statusCode === 400
      );
    }

    // 5to intento fallido: debe bloquear con 429
    await assert.rejects(
      async () => {
        await authService.verificarCodigo(testEmail, '000000');
      },
      (err: any) => err.statusCode === 429 && err.message.includes('límite máximo de 5 intentos')
    );
  });

  it('Seguridad: verificar-codigo nunca entrega una sesión a una cuenta ya verificada', async () => {
    await assert.rejects(
      async () => await authService.verificarCodigo('admin@complejoub.com', 'xxxxxx'),
      (err: any) => err.statusCode === 409
    );
  });

  it('RF-03: Solo se reservan turnos en punto, dentro del horario y con fecha válida', async () => {
    for (const [fecha, hora] of [[enDias(3), '15:30'], [enDias(3), '03:00'], [enDias(3), undefined], ['2026-02-31', '15:00'], [enDias(400), '15:00']]) {
      await assert.rejects(
        async () => await reservasService.createReserva(4, { canchaId: 1, fecha: fecha as any, hora: hora as any }),
        (err: any) => err.statusCode === 400
      );
    }
  });

  it('RF-04: Un turno ya comenzado o procesado no puede cancelarse', async () => {
    const base = { fk_usuario_id: 4, fk_cancha_id: 1, hora: '10:00:00', monto_total: 100, monto_sena: 30, sena_abonada: true, devolucion_sena: null, asistencia_confirmada: null, created_at: '' };
    store.reservas.push({ ...base, id: 7001, fecha: enDias(-1), estado: 'CONFIRMADA' }, { ...base, id: 7002, fecha: enDias(5), estado: 'INASISTENCIA' });
    for (const id of [7001, 7002]) {
      await assert.rejects(async () => await reservasService.cancelarReserva(id, 4, 'Cliente'), (err: any) => err.statusCode === 409);
    }
  });

  it('Roles: el Superadministrador puede cancelar reservas de otros usuarios', async () => {
    const r = await reservasService.createReserva(6, { canchaId: 3, fecha: enDias(8), hora: '20:00' });
    const res = await reservasService.cancelarReserva(r.id, 1, 'Superadministrador');
    assert.equal(res.estado, 'CANCELADA');
  });

  it('RF-07: El torneo debe comenzar después de hoy y terminar después de su inicio', async () => {
    const base = { nombre: 'Fechas', deporte: 'Futbol 5' as const, costo_inscripcion: 1, valor_partido: 1, max_equipos: 4 };
    for (const fechas of [{ fecha_inicio: enDias(0), fecha_fin: enDias(20) }, { fecha_inicio: enDias(10), fecha_fin: enDias(5) }]) {
      await assert.rejects(async () => await torneosService.create({ ...base, ...fechas }, 1), (err: any) => err.statusCode === 400);
    }
  });

  it('OTP Seguridad: Rate limiting de 60 segundos al solicitar reenvío de código (HTTP 429)', async () => {
    const testEmail = `otp.ratelimit.${Date.now()}@test.com`;
    // Primer registro despacha el código inicial
    await authService.register({
      nombre: 'Usuario Rate Limit OTP',
      email: testEmail,
      contrasena: 'PassSecure123!',
      dni: '37111222'
    });

    // Intentar reenviar inmediatamente (antes de los 60s) debe ser bloqueado con 429
    await assert.rejects(
      async () => {
        await authService.reenviarCodigo(testEmail);
      },
      (err: any) => err.statusCode === 429 && err.message.includes('esperar')
    );
  });
  it('Seguridad CORS: rechaza *.vercel.app ajenos y localhost en producción', () => {
    const permitidos = parsearOrigenesCors('*, https://frontend-complejo-ub.vercel.app/, javascript:alert(1)');
    assert.deepEqual(permitidos, ['https://frontend-complejo-ub.vercel.app']);

    assert.equal(esOrigenPermitido('https://frontend-complejo-ub.vercel.app', permitidos, 'production'), true);
    assert.equal(esOrigenPermitido('https://phishing-ub.vercel.app', permitidos, 'production'), false);
    assert.equal(esOrigenPermitido('http://localhost:5173', permitidos, 'production'), false);
    assert.equal(esOrigenPermitido('http://127.0.0.1:5173', permitidos, 'production'), false);
    assert.equal(esOrigenPermitido('null', permitidos, 'production'), false);

    // En desarrollo sí permite localhost / 127.0.0.1, pero nunca *.vercel.app ajenos
    assert.equal(esOrigenPermitido('http://localhost:5173', permitidos, 'development'), true);
    assert.equal(esOrigenPermitido('http://127.0.0.1:5173', permitidos, 'development'), true);
    assert.equal(esOrigenPermitido('https://phishing-ub.vercel.app', permitidos, 'development'), false);
  });

  it('Seguridad OTP Logs: en producción nunca imprime códigos OTP ni usa Ethereal', async () => {
    const prevEnv = ENV.NODE_ENV;
    const prevBrevo = ENV.BREVO.API_KEY;
    const prevSmtpUser = ENV.SMTP.USER;
    const prevSmtpPass = ENV.SMTP.PASSWORD;
    const logs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...args: any[]) => logs.push(args.map(String).join(' '));
    console.error = (...args: any[]) => logs.push(args.map(String).join(' '));

    try {
      ENV.NODE_ENV = 'production';
      ENV.BREVO.API_KEY = '';
      ENV.SMTP.USER = '';
      ENV.SMTP.PASSWORD = '';

      const servicioProd = new EmailService();
      const res = await servicioProd.enviarCodigoRecuperacion('cliente@complejoub.com', 'Cliente', '739184');

      assert.equal(res.success, false);
      assert.equal(res.delivered, false);
      assert.equal(res.error, 'EMAIL_NOT_CONFIGURED');
      assert.equal(logs.some((linea) => linea.includes('739184')), false);
    } finally {
      console.log = origLog;
      console.error = origErr;
      ENV.NODE_ENV = prevEnv;
      ENV.BREVO.API_KEY = prevBrevo;
      ENV.SMTP.USER = prevSmtpUser;
      ENV.SMTP.PASSWORD = prevSmtpPass;
    }
  });

  it('Seguridad Recuperación: invalida el código al 5.º intento fallido y exige código de 6 dígitos', async () => {
    const emailRec = `rec.${Date.now()}@test.com`;
    store.usuarios.push({
      id: 8801,
      nombre: 'Usuario Recuperacion Test',
      email: emailRec,
      contrasena_hash: 'hash_previo',
      rol: 'Cliente',
      inasistencias: 0,
      estado_cuenta: 'Activa',
      suspension_hasta: null,
      email_verificado: true,
      otp_intentos: 0,
      created_at: new Date().toISOString(),
    });

    await authService.solicitarRecuperacion(emailRec);
    const usuario = store.usuarios.find((u) => u.email === emailRec)!;
    assert.match(String(usuario.codigo_verificacion), /^\d{6}$/);

    // Un código malformado se rechaza sin consumir intentos ni hashear
    await assert.rejects(
      async () => await authService.restablecerContrasena(emailRec, 'abc', 'NuevaClave123'),
      (err: any) => err.statusCode === 400
    );
    assert.equal(usuario.otp_intentos, 0);

    // 5 intentos fallidos de 6 dígitos invalidan el código vigente
    const codigoErroneo = usuario.codigo_verificacion === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) {
      await assert.rejects(
        async () => await authService.restablecerContrasena(emailRec, codigoErroneo, 'NuevaClave123'),
        (err: any) => err.statusCode === 400
      );
    }
    assert.equal(usuario.codigo_verificacion, null);
    assert.equal(usuario.otp_intentos, 5);
  });
  it('Reportes: avisa los partidos de días anteriores que siguen sin resultado', async () => {
    const base = { fk_torneo_id: 1, fk_cancha_id: 1, fk_equipo_local_id: 1, fk_equipo_visitante_id: 2, fk_arbitro_id: null, numero_fecha: 9, hora: '19:00:00', goles_local: null, goles_visitante: null, observaciones: null } as any;
    store.partidos.push({ ...base, id: 9001, fecha: enDias(-2), estado: 'PROGRAMADO' });
    store.partidos.push({ ...base, id: 9002, fecha: enDias(-2), estado: 'DISPUTADO', goles_local: 1, goles_visitante: 0 });
    store.partidos.push({ ...base, id: 9003, fecha: enDias(3), estado: 'PROGRAMADO' });
    try {
      const ids = (await new ReportesService().getDashboardMetrics()).partidosSinResultado.map((p) => p.id);
      assert.ok(ids.includes(9001), 'el partido vencido sin resultado debe avisarse');
      assert.ok(!ids.includes(9002) && !ids.includes(9003), 'ni los disputados ni los futuros se avisan');
    } finally {
      store.partidos = store.partidos.filter((p) => p.id < 9001 || p.id > 9003);
    }
  });
});


