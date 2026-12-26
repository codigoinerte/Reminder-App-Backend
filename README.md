# Backend — WhatsApp Scheduler

API multiusuario para programar mensajes de WhatsApp. Cada usuario vincula su
propio WhatsApp (una instancia de [Evolution API](https://github.com/EvolutionAPI/evolution-api)
por usuario) y el backend envía sus recordatorios desde esa cuenta.

Express 5 + TypeScript, Postgres (driver `postgres.js`), scheduler con
`node-cron` y Evolution API como puerta de enlace a WhatsApp.

> Proyecto personal desarrollado con asistencia de IA (Claude Code).

Clientes: la web ([reminder-web](https://github.com/codigoinerte/reminder-web))
y una app móvil. Esta API es compatible con ambos: la app antigua puede seguir
enviando un solo destinatario (`contactNumber`) y funciona igual.

## Qué hace

- **Cuentas:** el número de WhatsApp es el usuario. Se registra vinculando el
  WhatsApp (código de emparejamiento) y fijando una contraseña. Recuperación de
  contraseña con un código de 6 dígitos que llega al propio WhatsApp.
- **Recordatorios:** una vez, diarios, semanales, mensuales o personalizados
  (días de la semana), con **varias horas**, texto propio por hora y
  **variantes del mensaje** que se alternan.
- **Varios destinatarios:** hasta `MAX_RECIPIENTS` (5 por defecto) entre
  **personas y grupos** donde el usuario puede escribir. El mismo mensaje se
  reparte en una ventana de ~5 minutos para no enviarlo a todos a la vez.
  `{nombre}` se reemplaza por el primer nombre solo en los destinatarios marcados.
- **Entregas fiables:** resultado por destinatario, 1 reintento en errores
  pasajeros y pausa automática si WhatsApp está desconectado (ver
  [Cómo funciona el scheduler](#cómo-funciona-el-scheduler)).

## Requisitos

- Node 20+ (la imagen de Docker usa Node 22).
- **Postgres.** En producción es el contenedor interno `appdb` del
  `docker-compose.yml` (ver `DEPLOY.md`); en desarrollo puede ser ese mismo
  contenedor, Neon (https://neon.tech) u otra instancia local.
- **Evolution API** accesible (`http://localhost:8080` por defecto). El
  `docker-compose.yml` ya la levanta junto con su Postgres y Redis.

## Configuración

```bash
cp .env.example .env     # y complétalo
```

| Variable                    | Descripción                                                                 |
| --------------------------- | --------------------------------------------------------------------------- |
| `PORT`                      | Puerto del backend (default `3000`).                                        |
| `DATABASE_URL`              | Connection string de Postgres. En producción la arma `docker-compose.yml` a partir de `APP_DB_PASSWORD` (ver `DEPLOY.md`). |
| `EVOLUTION_BASE_URL`        | URL de Evolution API (default `http://localhost:8080`).                     |
| `EVOLUTION_API_KEY`         | API key global de Evolution (header `apikey`). Obligatoria.                 |
| `EVOLUTION_INSTANCE_PREFIX` | Prefijo de instancia; cada usuario usa `{prefijo}-{numero}` (default `whatsapp-scheduler`). |
| `JWT_SECRET`                | Secreto para firmar la sesión. Obligatorio: mínimo 32 caracteres y no puede ser el valor de ejemplo. |
| `JWT_EXPIRES_IN`            | Duración de la sesión (default `7d`).                                       |
| `CORS_ORIGINS`              | Orígenes web permitidos, separados por coma (p. ej. el dominio de la web). Vacío = cualquier origen (no recomendado en producción). La app móvil no usa CORS. |
| `MAX_RECIPIENTS`            | Máximo de destinatarios por recordatorio, de 1 a 10 (default `5`). Un valor inválido detiene el arranque. |
| `CRON_EXPRESSION`           | Frecuencia del scheduler (default `* * * * *` = cada minuto).               |

## Ejecutar

**Con Docker (recomendado, es lo que se usa en producción):**

```bash
docker compose up -d --build
docker compose run --rm backend npm run migrate:prod   # crea/actualiza las tablas
curl http://127.0.0.1:7002/health                       # → {"ok":true}
```

**En desarrollo, sin contenedor para el backend** (necesitas Postgres y
Evolution accesibles y `DATABASE_URL` apuntando a ellos):

```bash
npm install
npm run migrate    # crea/actualiza las tablas (idempotente)
npm run dev        # recarga en caliente
```

Al arrancar verás `🚀 Backend escuchando en el puerto …` y `[scheduler] activo`.

| Script                     | Qué hace                                                  |
| -------------------------- | --------------------------------------------------------- |
| `npm run dev`              | Desarrollo con recarga (`tsx watch`).                     |
| `npm run build`            | Compila a `dist/`.                                        |
| `npm run start:prod`       | Arranca lo compilado (`node dist/index.js`).              |
| `npm run migrate` / `migrate:prod` | Migración de base de datos (fuente / compilado).  |
| `npm run typecheck`        | Comprueba tipos sin compilar.                             |
| `npm test`                 | Pruebas unitarias y de rutas (Vitest + Supertest).        |
| `npm run test:integration` | Pruebas contra un Postgres real y desechable (necesita Docker). |

Para desplegar en un VPS (Docker Compose + Apache con HTTPS) sigue `DEPLOY.md`.

## API

Todas las rutas, salvo `/health` y `/auth/*`, exigen `Authorization: Bearer <token>`
(el token se obtiene en `/auth/register` o `/auth/login`).

### Auth

| Método | Ruta             | Descripción                                                                 |
| ------ | ---------------- | --------------------------------------------------------------------------- |
| POST   | `/auth/connect`  | Crea la instancia y devuelve el código de emparejamiento (`{ number }`).    |
| POST   | `/auth/cancel`   | Cancela una vinculación en curso.                                           |
| GET    | `/auth/state`    | Estado de conexión y si el número ya está registrado (`?number=`).          |
| POST   | `/auth/register` | Fija la contraseña (solo si el WhatsApp ya está vinculado) y abre sesión.   |
| POST   | `/auth/login`    | Inicia sesión con número y contraseña.                                      |
| POST   | `/auth/forgot`   | Envía un código de 6 dígitos al propio WhatsApp de la cuenta.               |
| POST   | `/auth/reset`    | Cambia la contraseña con el código y abre sesión.                           |

### Recordatorios

| Método | Ruta                      | Descripción                                          |
| ------ | ------------------------- | ---------------------------------------------------- |
| GET    | `/schedules`              | Lista los recordatorios, con destinatarios y último envío de cada uno. |
| POST   | `/schedules`              | Crea un recordatorio.                                |
| PUT    | `/schedules/:id`          | Edita un recordatorio.                               |
| PATCH  | `/schedules/:id/enabled`  | Activa o pausa (`{ "enabled": true }`).              |
| DELETE | `/schedules/:id`          | Elimina un recordatorio.                             |
| GET    | `/schedules/limits`       | Límites configurados (`{ "maxRecipients": 5 }`).     |

### WhatsApp

| Método | Ruta                  | Descripción                                                              |
| ------ | --------------------- | ------------------------------------------------------------------------ |
| GET    | `/whatsapp/status`    | Estado de conexión y número.                                             |
| GET    | `/whatsapp/contacts`  | Contactos de WhatsApp del usuario (solo personas). `409` si no está conectado. |
| GET    | `/whatsapp/groups`    | Grupos donde el usuario **puede escribir** (se ocultan los «solo administradores» donde no es admin). Caché de 10 min; `?refresh=1` la renueva. `409` si no está conectado, `503` si WhatsApp aún sincroniza. |
| POST   | `/whatsapp/reconnect` | Regenera el código de emparejamiento cuando la sesión se cayó.           |
| DELETE | `/whatsapp/logout`    | Desvincula WhatsApp (conserva la cuenta y los recordatorios).            |
| DELETE | `/whatsapp/account`   | Borra la instancia, los recordatorios, sus destinatarios y entregas, y la cuenta. |

Además, `GET /health` es el healthcheck.

### Asistente IA (opcional)

Solo existe con `AI_ENABLED=true`. Detalle, decisiones y pendientes en
[`docs/ASISTENTE_IA.md`](docs/ASISTENTE_IA.md).

| Método | Ruta | Descripción |
| ------ | ---- | ----------- |
| GET / PUT | `/ai/settings` | Estado completo / instrucciones y límites. |
| PUT | `/ai/enabled` | Enciende (exige consentimiento y proveedor) o apaga. |
| PUT | `/ai/active` | Elige el proveedor en uso. |
| PUT / DELETE | `/ai/providers/:provider` | Guarda (cifrada) o elimina una API key. Nunca se devuelve. |
| POST | `/ai/providers/:provider/test` | Prueba la clave y el modelo. |
| GET | `/ai/providers/:provider/models` | Modelos disponibles. |
| GET / PUT | `/ai/auto` | Respuestas automáticas: estado / encender (exige consentimiento) o apagar. |
| PUT | `/ai/auto/settings` | Minutos de pausa y límite diario. |
| PUT / DELETE | `/ai/auto/contacts/:phone` | Agrega, cambia o quita un contacto. |
| POST | `/ai/auto/contacts/:phone/resume` | Quita la pausa. |
| GET / PUT | `/ai/groups` | IA en grupos: estado / encender (exige consentimiento) o apagar. |
| PUT / DELETE | `/ai/groups/:groupId` | Agrega, cambia o quita un grupo. |
| GET / POST | `/ai/documents` | Lista los PDF / sube uno (`?name=`, cuerpo `application/pdf`). |
| PUT / DELETE | `/ai/documents/:id` | Lo activa en el chat propio / lo elimina. |
| POST | `/webhook/evolution` | Avisos de Evolution. Solo red interna, con secreto. |

### Forma de un recordatorio (POST/PUT body)

```json
{
  "title": "Reunión del equipo",
  "message": "Hola {nombre}, la reunión es a las 9.",
  "scheduleDate": "2026-12-25T14:00:00.000Z",
  "repeatType": "weekly",
  "enabled": true,
  "times": [
    { "hour": 14, "minute": 0 },
    { "hour": 20, "minute": 30, "message": "Texto solo para esta hora" }
  ],
  "sameMessage": false,
  "messageVariants": ["Buenos días {nombre}, ¿listos?"],
  "recipients": [
    { "type": "contact", "id": "51999999999", "name": "Ana Pérez", "personalize": true },
    { "type": "group", "id": "120363000000000000@g.us", "name": "Equipo", "personalize": false }
  ]
}
```

- `repeatType`: `once` | `daily` | `weekly` | `monthly` | `custom` (`custom`
  exige `weekDays`, de 0 = domingo a 6 = sábado).
- `hour` y `minute` van en **UTC**: el cliente convierte desde la hora local.
- `recipients`: de 1 a `MAX_RECIPIENTS`, sin repetidos. `type` es `contact`
  (número con código de país) o `group` (JID `…@g.us`). `personalize` reemplaza
  `{nombre}` por el primer nombre de la persona; en los demás se quita el marcador.
  Un grupo sin permiso de escritura se rechaza (`400`).
- **Compatibilidad:** sin `recipients`, se usa `contactNumber` / `contactName`
  (formato anterior). El primer destinatario siempre queda también en
  `contactNumber` / `contactName`. Al editar sin `recipients` solo cambia el
  primero y se conservan los demás.
- Las respuestas incluyen `recipients[].lastDelivery` (`status`, `error`, `at`) con
  el resultado del último envío a cada destinatario.

## Cómo funciona el scheduler

Cada minuto (`CRON_EXPRESSION`), en dos fases:

1. **Despachar:** las horas (`schedule_times`) que ya tocan se convierten en
   **entregas**, una por destinatario, con el mismo texto (una sola variante por
   ciclo) y repartidas al azar en una ventana de 5 minutos, con al menos 20 s
   entre una y otra. En ese momento el ciclo avanza a la próxima fecha, así que
   **un fallo de envío nunca detiene un recordatorio repetitivo**.
2. **Enviar:** se envían las entregas vencidas, cada usuario por su propia
   instancia de Evolution (los usuarios en paralelo, los envíos de uno en
   secuencia).
   - **Error pasajero:** 1 reintento a los 2 minutos.
   - **Error permanente** (p. ej. el número no tiene WhatsApp): falla sin reintento.
   - **WhatsApp desconectado:** las entregas esperan sin gastar intentos y se
     reanudan al reconectar. Las que llevan más de 2 horas esperando se omiten,
     para no mandar mensajes viejos.
   - Al arrancar, lo que quedó «enviándose» se marca como fallido (no se reenvía,
     para evitar duplicados). El historial de entregas se limpia a los 30 días.

## Seguridad

- Contraseñas con bcrypt (se rechazan las más comunes) y JWT con `issuer` y `audience`.
- Respuesta de login idéntica si la cuenta no existe o la contraseña falla.
- Bloqueo temporal por cuenta tras intentos fallidos y límites de peticiones por IP
  y por usuario en login, registro, recuperación, grupos y escritura.
- Código de recuperación de 6 dígitos con caducidad de 10 minutos y 5 intentos, guardado con hash.
- Validación de todas las entradas con zod, `helmet` y CORS configurable.
- Los límites y bloqueos viven en memoria: esto asume **una sola instancia** del backend.
- La imagen de Docker corre sin root, con healthcheck y rotación de logs.

## Modelo de datos

El esquema está en `src/db/migrate.ts` (idempotente: se puede correr siempre).

- **`users`**: cuenta (número), datos de su instancia de Evolution, hash de contraseña y de recuperación.
- **`schedules`**: el recordatorio (título, mensaje, patrón de repetición, variantes).
- **`schedule_times`**: cada hora del recordatorio, con su próximo disparo.
- **`schedule_recipients`**: destinatarios (persona o grupo) y si se personaliza `{nombre}`.
- **`schedule_deliveries`**: cola de entregas con estado, intentos, error y hora de envío.
- **`ai_*`**: asistente IA (configuración, claves cifradas, conversación temporal y uso).

Al eliminar un recordatorio o la cuenta se borran en cascada sus destinatarios y entregas.

## Pruebas

```bash
npm test                  # unitarias y de rutas, con Evolution y la base simuladas
npm run test:integration  # Postgres real en un contenedor temporal (puerto 55432)
```

Las de integración aplican la migración y ejercitan el SQL del repositorio y el
scheduler completo de punta a punta; el contenedor se crea y se destruye solo.
