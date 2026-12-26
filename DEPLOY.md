# Despliegue en VPS — WhatsApp Scheduler

Flujo: **código en GitHub** → `git pull` en el VPS → **Docker Compose** levanta
el backend (en `127.0.0.1:7002`) + Evolution (interno) → **Apache** hace de
reverse proxy con HTTPS desde tu subdominio.

```
                               ┌──────────────────── VPS ─────────────────────────┐
  Internet ── 443 ──►         │  Apache (HTTPS / certbot)                          │
   reminderapp.tester.org.pe   │    └─ reverse proxy → 127.0.0.1:7002             │
                               │  ┌─ Docker ─────────────────────────────────────┐ │
                               │  │ backend (127.0.0.1:7002 → :3000) ─► appdb     │ │
                               │  │ backend ─► evolution:8080 (interno)           │ │
                               │  │ evolution ─► evolution_db + evolution_redis   │ │
                               │  └───────────────────────────────────────────────┘ │
                               └────────────────────────────────────────────────────┘
  APK (móvil) ── HTTPS ──► https://reminderapp.tester.org.pe
```

- El backend usa **`appdb`** (Postgres interno del compose) para sus datos
  (users + schedules + schedule_times). Antes esto vivía en Neon (nube); ver el
  paso de migración más abajo.
- **Evolution es interno**: no se expone a internet, solo el backend lo alcanza.
- **Apache** (que ya tienes) es el único que escucha en 80/443. Docker NO usa
  Caddy ni ocupa esos puertos.

---

## 1. Subir el código a GitHub (desde tu PC)

Este repo es **solo el backend** (incluye también los archivos de despliegue:
compose, apache, esta guía). Sube **solo lo necesario** (`node_modules` y `.env`
quedan excluidos por `.gitignore`):

```bash
cd /home/fredy/Desktop/open-projects/reminder-app/backend
git init
git add .
git commit -m "Backend + despliegue Docker/Apache"
# crea el repo en GitHub (privado recomendado) y luego:
git remote add origin git@github.com:TU_USUARIO/reminderapp-backend.git
git push -u origin main
```

> Verifica que el `.env` NO se subió: `git ls-files | grep .env` debe mostrar
> solo `.env.example` y `.env.deploy.example`, nunca un `.env` real.

---

## 2. En el VPS: instalar Docker (si falta) y clonar

```bash
ssh usuario@IP_VPS

# Docker (si no lo tienes)
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker $USER   # luego cierra y reabre sesión
docker compose version

# Clonar el repo
cd ~
git clone git@github.com:TU_USUARIO/reminderapp-backend.git
cd reminderapp-backend
```

---

## 3. Configurar los secretos (`.env`)

```bash
cp .env.deploy.example .env
nano .env
```

Genera los secretos y pégalos:
```bash
openssl rand -hex 32   # → EVOLUTION_API_KEY
openssl rand -hex 24   # → EVOLUTION_DB_PASSWORD
openssl rand -hex 24   # → APP_DB_PASSWORD  (password del Postgres appdb)
openssl rand -hex 48   # → JWT_SECRET
```
Define también los **orígenes web permitidos** (CORS), separados por coma, con el dominio
final de la web (sin barra final):
```bash
CORS_ORIGINS=https://tu-web.vercel.app
```
Si lo dejas vacío la API acepta cualquier origen web y avisa al arrancar. La app móvil no
usa CORS, así que no hace falta listarla.

Ya **no** hace falta `DATABASE_URL` de Neon: el compose la arma sola apuntando a
`appdb`. No hay dominios en este `.env`: el subdominio vive en la config de
Apache (paso 6).

> Si vienes de una instalación previa con Neon, **antes** del paso 5 haz la
> migración de datos (sección **5-bis**) para no perder usuarios ni
> recordatorios.

---

## 4. Levantar Docker

```bash
docker compose up -d --build
docker compose ps                 # backend + evolution + db + redis "running"
docker compose logs -f backend
```

El backend queda escuchando en `127.0.0.1:7002` (solo localhost del VPS).
Verifica localmente, sin pasar aún por Apache:
```bash
curl http://127.0.0.1:7002/health   # → {"ok":true}
```

---

## 5. Migrar la base de datos (una sola vez)

Crea el esquema (tablas `users`, `schedules`, `schedule_times` + columnas). Es
idempotente: se puede correr varias veces.

```bash
docker compose run --rm backend npm run migrate:prod
```

---

## 5-bis. Migrar datos de Neon → `appdb` (solo si vienes de Neon en PROD)

El VPS tenía **su propia** conexión Neon (distinta a la de desarrollo). Para no
perder usuarios ni recordatorios, copia esos datos al Postgres interno `appdb`.
Hazlo en una ventana de baja actividad.

```bash
cd ~/reminderapp-backend

# 0) URL de Neon de PROD (la que tenías en el .env viejo). Expórtala en el MISMO
#    terminal donde correrás los comandos (si abres otra shell, se pierde).
export NEON_PROD_URL="postgresql://USER:PASSWORD@ep-xxxx.region.aws.neon.tech/DBNAME?sslmode=require"
echo "$NEON_PROD_URL"   # confirma que NO sale vacío (si vacío, pg_dump cae al socket local)

# 1) Detener SOLO el backend para que no escriba durante la copia.
docker compose stop backend

# 2) Dump de la Neon de PROD (solo tablas de datos, sin dueños/permisos).
#    OJO con la versión: la imagen de pg_dump debe ser >= la de Neon, o falla con
#    "server version mismatch". Neon suele correr Postgres 17 → usa postgres:17.
docker run --rm postgres:17-alpine \
  pg_dump "$NEON_PROD_URL" --no-owner --no-privileges -t users -t schedules \
  > neon_prod_dump.sql

# 3) Levantar SOLO appdb y restaurar el dump. (El restore es SQL plano, así que
#    psql de postgres:16 del contenedor appdb lo acepta sin problema.)
docker compose up -d appdb
sleep 5
cat neon_prod_dump.sql | docker compose exec -T appdb psql -U app -d reminders

# 4) IMPORTANTE: reconstruye la imagen del backend ANTES de migrar. `run` NO
#    reconstruye sola; si usas la imagen vieja (con el driver de Neon), el
#    migrate intenta conectar a Neon y falla con "fetch failed / ECONNREFUSED :443".
docker compose build backend

# 5) Migración idempotente: crea schedule_times + columnas nuevas y genera
#    una fila hija por cada schedule existente.
docker compose run --rm backend npm run migrate:prod

# 6) Verificar los conteos (deben coincidir con lo que tenías en Neon).
docker compose exec appdb psql -U app -d reminders \
  -c "select count(*) from users; select count(*) from schedules; select count(*) from schedule_times;"
```

Luego continúa con el paso 4 (`docker compose up -d --build`) para levantar todo.

**Rollback:** la Neon de prod solo se leyó (`pg_dump`), queda intacta. Si algo
falla, vuelve al código/`.env` anteriores (`DATABASE_URL` de Neon) y
`docker compose up -d --build`.

**Post-migración:** una vez estable, da de baja / rota la credencial de Neon. A
partir de aquí el dato de verdad es el volumen `app_pgdata` → inclúyelo en tus
backups.

---

## 6. Configurar Apache como reverse proxy + HTTPS

El subdominio `reminderapp.tester.org.pe` ya apunta al VPS. Configura Apache:

```bash
# Módulos de proxy
sudo a2enmod proxy proxy_http headers

# Copia el VirtualHost de ejemplo y ajusta el ServerName a tu subdominio
sudo cp ~/reminderapp-backend/apache-backend.conf.example \
        /etc/apache2/sites-available/reminderapp.conf
sudo nano /etc/apache2/sites-available/reminderapp.conf   # reminderapp.tester.org.pe

sudo a2ensite reminderapp.conf
sudo systemctl reload apache2

# Emitir el certificado HTTPS (certbot añade el VirtualHost :443 y el ProxyPass)
sudo certbot --apache -d reminderapp.tester.org.pe
```

> Tras certbot, asegúrate de que las directivas `ProxyPass`/`ProxyPassReverse`
> queden dentro del VirtualHost `:443`. Certbot suele copiarlas; si no, muévelas
> al archivo `*-le-ssl.conf` que genera.

---

## 7. Verificar de punta a punta

```bash
curl https://reminderapp.tester.org.pe/health      # → {"ok":true}
```

Esa es la URL del backend lista para el APK.

---

## 8. Actualizar tras cambios de código

```bash
# en tu PC
git add . && git commit -m "cambios" && git push

# en el VPS
cd ~/reminderapp-backend
git pull
docker compose up -d --build backend
```

> Esta versión añade columnas para recuperar la contraseña: tras reconstruir, corre la
> migración (idempotente) con `docker compose run --rm backend npm run migrate:prod`.

> **Asistente IA:** añade tablas `ai_*` (misma migración) y un filtro que evita que Evolution guarde
> los mensajes en sus logs. Para aplicarlo hay que recrear también ese contenedor:
> `docker compose up -d evolution`. Sin `AI_ENABLED=true` lo demás no cambia. Pasos
> completos, con respaldo y vuelta atrás: `docs/DESPLIEGUE_IA.md`.

### Imagen Docker (ligera)

El `Dockerfile` tiene 3 etapas: `deps` (solo dependencias de producción), `build` (compila
TypeScript a `dist/`) y `runtime` (node:alpine + `node_modules` de producción + `dist/`).
La imagen final no lleva código fuente, compilador, `tsx` ni vitest, corre como usuario
`node` (sin root) y se ejecuta con `node dist/index.js`.

| | Antes | Ahora |
|---|---|---|
| Imagen del backend | 349 MB | 178 MB (de los cuales 168 MB son Node) |
| `node_modules` | 135 MB | 15 MB |
| RAM del backend | ~113 MiB | ~46 MiB |

Además: `HEALTHCHECK` (`docker compose ps` muestra `healthy`), `init: true`, tope de memoria
de 512 MB para el backend, cierre ordenado con SIGTERM (`docker stop` tarda menos de 1 s) y
rotación de logs (10 MB × 3 por contenedor) para que no llenen el disco.

En desarrollo local nada cambia: `npm run dev`, `npm start` y `npm run migrate` siguen usando
`tsx`. Los scripts `build`, `start:prod` y `migrate:prod` son los de la imagen compilada.

### Seguridad de la API

- **Validación:** toda la entrada pasa por esquemas de `src/validation.ts` (tipos, largos
  y formatos); las consultas SQL siempre van parametrizadas.
- **Fuerza bruta:** límite por IP (`src/middleware/rateLimit.ts`) y bloqueo **por cuenta**
  tras 5 fallos seguidos (15 min, el doble en cada bloqueo seguido, tope 4 h). Los límites
  viven en memoria: se reinician con el contenedor y asumen **una sola instancia** del backend.
- **Login:** «Número o contraseña incorrectos» tanto si la cuenta no existe como si la
  contraseña falla, con el mismo costo de cálculo.
- **Recuperar contraseña:** `POST /auth/forgot` envía un código de 6 dígitos al propio
  WhatsApp de la cuenta (necesita su instancia conectada); `POST /auth/reset` lo canjea
  (10 min de vigencia, 5 intentos, un solo uso).
- **Varios destinatarios y grupos:** un recordatorio admite hasta `MAX_RECIPIENTS` destinatarios
  (por defecto 5, de 1 a 10; en el `.env`) entre personas y grupos donde puedas escribir. Al llegar la hora se crea una *entrega* por destinatario,
  repartidas al azar en una ventana de 5 minutos (mínimo 20 s entre una y otra); la lista de grupos sale de
  lista con `GET /whatsapp/groups` (caché de 10 min, Evolution tarda ~10 s). `{nombre}` se
  reemplaza por el primer nombre solo en los destinatarios marcados «personalizar»; en los
  demás el marcador se quita.
- **Fallos:** el ciclo avanza al crear las entregas, así que un fallo nunca detiene un
  recordatorio repetitivo. Error pasajero → 1 reintento a los 2 min; error permanente
  (número sin WhatsApp) → sin reintento. Con WhatsApp desconectado las entregas esperan
  (sin gastar intentos) y se reanudan al reconectar; las que llevan más de 2 h esperando se
  omiten para no mandar mensajes viejos.
- **Tests:** `npm test` (unitarias) y `npm run test:integration` (Postgres real en un
  contenedor temporal; necesita Docker).

---

## 9. Operación

```bash
docker compose logs -f backend       # logs del backend
docker compose restart backend       # reiniciar
docker compose down                  # parar (los datos persisten en volúmenes)
```

Backups: volúmenes `app_pgdata` (NUESTROS datos: users + schedules +
schedule_times), `evolution_pgdata` y `evolution_instances` (sesiones de
WhatsApp). Ejemplo de dump de nuestros datos:
`docker compose exec -T appdb pg_dump -U app reminders > backup_$(date +%F).sql`

---

## 10. Generar el APK release (apuntando a producción)

Cuando `https://reminderapp.tester.org.pe/health` responda OK:

1. En **`app/.env`** apunta a producción:
   ```env
   EXPO_PUBLIC_API_BASE_URL=https://reminderapp.tester.org.pe
   EXPO_PUBLIC_USE_MOCK=false
   ```
2. Como es HTTPS, ya **no hace falta** `usesCleartextTraffic` (puedes quitar el
   plugin `expo-build-properties` del `app.json`; dejarlo no rompe nada).
3. Build release con Gradle (el método de firma lo configuramos en ese momento):
   ```bash
   cd app
   npx expo prebuild --clean
   cd android
   export JAVA_HOME=/usr/local/android-studio/jbr
   ./gradlew :app:assembleRelease   # requiere keystore propio
   ```

---

## Troubleshooting

### `evolution` en loop `Restarting` — "P1000: Authentication failed ... credentials for `evolution` are not valid"

Pasa cuando el volumen `evolution_pgdata` se creó la PRIMERA vez con
`EVOLUTION_DB_PASSWORD` vacía (warning `"EVOLUTION_DB_PASSWORD" variable is not
set. Defaulting to a blank string`) y luego pusiste un valor en `.env`. Postgres
NO reinicializa un volumen existente → el hash guardado no coincide con la nueva
password.

La password vieja no se recupera (Postgres solo guarda su hash, y el `.env` no
se versiona). **No hace falta**: resetea el hash guardado para que coincida con
el `.env` actual, sin perder datos ni re-vincular WhatsApp. El socket local del
contenedor confía (`trust`), así que entras sin password y sobrescribes:

```bash
# Usa el MISMO valor que tengas hoy en EVOLUTION_DB_PASSWORD del .env
docker compose exec -T evolution_db \
  psql -U evolution -d evolution \
  -c "ALTER USER evolution PASSWORD 'EL_VALOR_DE_EVOLUTION_DB_PASSWORD';"

docker compose restart evolution
docker compose ps evolution          # debe quedar "Up", ya no "Restarting"
```

Alternativa (destructiva): borrar el volumen `evolution_pgdata` y re-vincular
WhatsApp desde cero: `docker compose down && docker volume rm backend_evolution_pgdata`.

### `migrate` falla con "fetch failed" / `ECONNREFUSED ...:443`

Estás corriendo la imagen VIEJA del backend (con el driver de Neon). `docker
compose run` no reconstruye sola. Corre `docker compose build backend` antes de
`docker compose run --rm backend npm run migrate:prod`.

### `pg_dump: server version mismatch`

La imagen de `pg_dump` es más vieja que el servidor Neon. Usa una imagen igual o
mayor (Neon ≈ Postgres 17 → `postgres:17-alpine`).

---

## Notas

- Evolution fijado en `atendai/evolution-api:v2.1.1`. Si cambias versión, revisa
  sus variables de entorno.
- El backend corre con `tsx` (sin paso de build), igual que en desarrollo.
- Mantén `EVOLUTION_API_KEY` estable: si la cambias con instancias ya creadas,
  habrá que revincular.
- Acceso interno a Evolution para depurar (no se expone a internet):
  `docker compose exec backend wget -qO- --header "apikey: $EVOLUTION_API_KEY" http://evolution:8080/instance/fetchInstances`
