# 🏟️ Complejo Deportivo UB — Backend API REST

API REST modular y de alto rendimiento para la gestión integral del **Complejo Deportivo UB** (Trabajo Práctico N° 1 - Universidad de Belgrano).

El sistema administra el ciclo de vida completo de alquileres de canchas (turnos de 1 hora, señas del 30%, políticas de cancelación y suspensiones por inasistencias), organización de torneos bajo modalidad liga Round-Robin, nóminas de equipos con restricción de jugador único, planillas arbitrales, sanciones disciplinarias y reportes de gestión.

---

## 🚀 Stack Tecnológico

* **Entorno de Ejecución:** [Node.js](https://nodejs.org/) (v20+ / ES Modules)
* **Lenguaje:** [TypeScript 5](https://www.typescriptlang.org/)
* **Framework Web:** [Express 4](https://expressjs.com/)
* **Base de Datos:** MySQL 8.0+ relacional con motor InnoDB (vía `mysql2/promise` con Connection Pooling)
* **Conexión resiliente:** Reintentos automáticos para bases que se suspenden por inactividad (Railway)
* **Seguridad y Autenticación:** JWT (JSON Web Tokens), Bcrypt (hashing de contraseñas), CORS, RBAC (Role-Based Access Control)
* **Testing:** Node.js Native Test Runner ejecutado con `tsx` para TypeScript sin etapa de compilación intermedia
* **Contenedores:** Docker & Docker Compose

---

## 📁 Arquitectura Modular del Proyecto

El código fuente sigue el patrón modular por dominio: cada funcionalidad agrupa sus rutas, controladores y servicios de negocio de forma desacoplada.

```
Backend-ComplejoUB/
├── database/                          # Scripts SQL DDL, DML y lógica procedural
│   ├── schema.sql                     # Creación de las 12 tablas relacionales con restricciones
│   ├── procedures_and_triggers.sql    # Procedimientos y triggers opcionales (solo instalación local)
│   └── seeds.sql                      # Datos iniciales (usuarios, canchas, torneos y partidos)
├── src/
│   ├── server.ts                      # Configuración de Express, middlewares y arranque HTTP
│   ├── routes.ts                      # Router centralizado (montado bajo /api/v1)
│   ├── config/
│   │   ├── env.ts                     # Validación tipada de variables de entorno
│   │   ├── database.ts                # Pool de conexiones MySQL y reconexión automática
│   │   ├── constants.ts               # Reglas de negocio en números (30%, 24 hs, 3 faltas...)
│   │   ├── migraciones.ts             # Columnas y tablas faltantes, sin borrar datos
│   │   ├── swagger.ts                 # Documentación OpenAPI de la API
│   │   └── in-memory-store.ts         # Almacén en memoria, solo para las pruebas unitarias
│   ├── middlewares/
│   │   ├── auth.middleware.ts         # Verificación del token JWT
│   │   ├── role.middleware.ts         # Permisos por rol
│   │   ├── database.middleware.ts     # Exige MySQL disponible
│   │   └── error.middleware.ts        # Manejador centralizado de errores y clase AppError
│   ├── modules/
│   │   ├── auth/                      # Registro, login y perfil autenticado
│   │   ├── canchas/                   # ABM de canchas, tarifas y disponibilidad de turnos
│   │   ├── reservas/                  # Turnos de 1h, seña 30%, cancelaciones e inasistencias
│   │   ├── torneos/                   # Creación de torneos y fixture Round-Robin automático
│   │   ├── partidos/                  # Planillas arbitrales, actas y tabla de posiciones
│   │   ├── equipos/                   # Nómina de jugadores y regla de jugador único (RF-16)
│   │   ├── lista-espera/              # Cola reactiva de turnos solicitados
│   │   ├── sanciones/                 # Tarjetas amarillas, rojas y suspensiones
│   │   ├── notificaciones/            # Notificaciones internas del sistema
│   │   ├── reportes/                  # Auditoría, facturación y estadísticas de ocupación
│   │   ├── admin/                     # Clientes, suspensiones, administradores y árbitros
│   │   └── email/                     # Envío de códigos por Brevo o SMTP
│   ├── utils/                         # Fechas, transacciones, notificaciones y vencimientos
│   └── __tests__/
│       ├── business-rules.test.ts     # 40 pruebas unitarias de reglas de negocio
│       └── integracion.test.ts        # 23 pruebas de la API completa contra MySQL
├── .env.example                       # Plantilla de variables de entorno
├── docker-compose.yml                 # Orquestación de contenedores (servicio MySQL 'db')
├── package.json                       # Scripts y dependencias del proyecto
└── tsconfig.json                      # Configuración del compilador TypeScript
```

---

## ⚡ Persistencia y conexión con MySQL

* Toda operación se guarda en **MySQL 8**. Si la base está suspendida, la API la despierta y espera hasta 25 segundos; si no responde, devuelve `503` y **nunca simula** que guardó.
* Al conectar se aplican **migraciones aditivas** (`src/config/migraciones.ts`): agregan columnas o tablas faltantes sin borrar datos.
* `GET /health` informa el último estado conocido sin despertar la base; `GET /health/db` la consulta activamente.
* El almacén en memoria existe únicamente para las pruebas unitarias (`npm test`).

---

## 🛠️ Instalación y Ejecución Paso a Paso

### 1. Clonar y Configurar Variables de Entorno

Crear el archivo `.env` a partir de la plantilla:

**En Windows (PowerShell):**
```powershell
Copy-Item .env.example .env
```

**En Windows (CMD):**
```cmd
copy .env.example .env
```

**En Linux / macOS:**
```bash
cp .env.example .env
```

Valores principales para completar en `.env` (la lista completa está en `.env.example`):
```ini
PORT=4000
NODE_ENV=development
DB_HOST=localhost
DB_PORT=3306
DB_USER=root
DB_PASSWORD=tu_password_local_mysql
DB_NAME=complejo_deportivo
JWT_SECRET=reemplazar_por_una_clave_propia
JWT_EXPIRES_IN=8h
CORS_ORIGIN=http://localhost:5173
```

---

### 2. Base de Datos MySQL (3 Opciones)

#### Opción A — Con Docker (Recomendada):
Levantar únicamente el contenedor de MySQL con la base de datos y scripts precargados:
```bash
docker compose up -d db
```

#### Opción B — MySQL Local ya instalado:
Importar los scripts en orden en tu motor MySQL local:
```bash
mysql -u root -p < database/schema.sql
mysql -u root -p < database/seeds.sql
mysql -u root -p < database/procedures_and_triggers.sql
```

#### Opción C — Script del proyecto:
```bash
npm run db:setup     # Crea esquema, procedimientos y datos de prueba en una base vacía
npm run db:migrate   # Actualiza una base existente sin borrar datos
```
`db:setup` se niega a ejecutarse sobre una base con tablas, salvo que se agregue `-- --borrar-datos`.

---

### 3. Instalar Dependencias y Levantar la API

```bash
# 1. Instalar dependencias
npm install

# 2. Modo desarrollo con recarga en caliente (hot-reload)
npm run dev

# 3. Compilar a JavaScript para producción
npm run build

# 4. Iniciar en modo producción
npm start
```

* **URL Base de la API:** `http://localhost:4000/api/v1`
* **Documentación Swagger:** `http://localhost:4000/api/v1/docs` · publicada: https://backend-complejoub.onrender.com/api/v1/docs
* **Health Check Endpoint:** `http://localhost:4000/api/v1/health`

---

## 🧪 Pruebas Automatizadas (Tests)

El proyecto cuenta con una suite de pruebas unitarias y de integración que validan el cumplimiento riguroso de las reglas de negocio de la cátedra:

```bash
npm test                   # Reglas de negocio, sin base de datos
npm run test:integracion   # API completa contra MySQL
```

Las de integración requieren una base descartable cuyo nombre termine en `_test` (se borra y recrea), indicada con `TEST_DB_HOST`, `TEST_DB_PORT`, `TEST_DB_USER`, `TEST_DB_PASSWORD` y `TEST_DB_NAME`.

### Reglas Verificadas en los Tests:
* **RF-03:** Cálculo exacto del 30% del costo total como seña obligatoria al reservar un turno de 1 hora.
* **RF-04:** Cancelación con más de 24 horas de anticipación reintegra la seña; con 24 horas o menos la seña se retiene.
* **RF-05:** Acumulación de 3 inasistencias consecutivas en reservas suspende automáticamente la cuenta del usuario por 14 días.
* **RF-07:** Eliminación controlada de torneos por administradores con limpieza de nóminas y fixture.
* **RF-09:** Algoritmo Round-Robin para torneos: soporte para cantidad impar de equipos asignando de manera rotativa la fecha libre (`canchaId: null`, `visitanteId: null`).
* **RF-11:** Criterios oficiales de desempate en tabla de posiciones ordenando por: 1° Puntos, 2° Diferencia de Gol (DG) y 3° Goles a Favor (GF).

---

## 🔑 Credenciales de Prueba (Seeds)

Las cuentas de prueba usan la contraseña definida en la variable `INITIAL_SEED_PASSWORD` (mínimo 8 caracteres), que no se publica en el repositorio.

| Rol | Correo Electrónico | Descripción de Uso |
| :--- | :--- | :--- |
| **Administrador** | `admin@complejoub.com` | Gestión total de canchas, creación de torneos, asignación de árbitros y reportes |
| **Árbitro** | `arbitro@complejoub.com` | Visualización de partidos asignados, confección de planillas arbitrales y actas |
| **Cliente / Capitán** | `lucas@gmail.com` | Reserva de canchas individuales, capitán del equipo "Los Galácticos" en torneos |
| **Cliente** | `mateo@gmail.com` | Jugador con 1 inasistencia previa para pruebas |
| **Cliente Suspendido** | `sancionado@gmail.com` | Usuario con 3 inasistencias y estado de cuenta suspendido por 14 días |

---

## 📡 Principales Endpoints de la API (`/api/v1`)

La lista completa, con parámetros y respuestas, está en Swagger (`/api/v1/docs`).

### 🔐 Autenticación (`/auth`)
* `POST /auth/register` — Registro de nuevos clientes.
* `POST /auth/login` — Autenticación con credenciales; retorna token JWT y datos del usuario.
* `GET  /auth/me` — Datos del usuario autenticado en sesión (`Bearer Token`).

### ⚽ Canchas (`/canchas`)
* `GET  /canchas` — Catálogo de canchas activas (filtrable por deporte: `Futbol 5`, `Futbol 8`, `Futbol 11`, `Tenis`, `Padel`).
* `GET  /canchas/:id/disponibilidad?fecha=YYYY-MM-DD` — Turnos libres y ocupados entre las 08:00 y las 23:00 (cada partido de torneo bloquea únicamente su cancha y horario, **RF-06**).
* `POST /canchas` — Creación de nuevas canchas *(Solo Administrador)*.

### 📅 Reservas (`/reservas`)
* `POST /reservas` — Solicitud de turno individual (calcula automáticamente seña del 30%).
* `POST /reservas/:id/cancelar` — Cancelación de reserva; evalúa plazo > 24hs para reembolso de seña.
* `PUT  /reservas/:id/inasistencia` — Registro de inasistencia; aplica suspensión de 14 días al llegar a 3 faltas.
* `GET  /reservas/mis-reservas` — Historial de reservas del cliente autenticado.

### 🏆 Torneos y Fixture (`/torneos`)
* `GET  /torneos` — Lista de torneos con estado y aranceles.
* `POST /torneos` — Creación de nuevo torneo *(Solo Administrador)*.
* `POST /torneos/:id/generar-fixture` — Generación algorítmica del fixture Round-Robin completo programando partidos en fines de semana y fechas libres rotativas.
* `GET  /torneos/:id/posiciones` — Tabla de posiciones actualizada en tiempo real según marcadores.

* `PUT  /torneos/:id` y `PUT /torneos/:id/cancelar` — Modificación y cancelación *(Solo Administrador)*.
* `GET  /torneos/:id/estadisticas` — Goleadores, tarjetas y rendimiento de equipos (**RF-21**).

### 📋 Partidos y Planilla Arbitral (`/partidos`)
* `GET  /partidos?torneoId=1` — Cronograma de partidos del torneo con filtros por fecha.
* `PUT  /partidos/:id/resultado` — Carga oficial del acta arbitral (goles local/visitante, observaciones) *(Árbitro / Administrador)*.
* `PUT  /partidos/:id/reprogramar` — Reprogramación de cancha, fecha u horario *(Solo Administrador)*.

### 👥 Equipos (`/equipos`)
* `POST /equipos` — Inscripción de equipo a torneo.
* `POST /equipos/:id/invitar` — Invitación a un jugador por DNI o correo, validando jugador único por torneo (**RF-14 / RF-16**).
* `POST /equipos/invitaciones/:id/responder` — Aceptación o rechazo de la invitación (**RF-15**).
* `PUT  /equipos/:id/penalizacion` — Descuento de puntos a un equipo *(Solo Administrador)*.
* `DELETE /equipos/:id` — Retiro de un equipo antes del fixture *(su capitán o Administrador)*.

### 📊 Reportes y Auditoría (`/reportes`)
* `GET  /reportes/dashboard` — Resumen ejecutivo de ingresos por señas/turnos, tasa de inasistencias y ocupación de canchas *(Solo Administrador)*.
* `GET  /reportes/auditoria` — Trazabilidad de operaciones críticas en el sistema.
