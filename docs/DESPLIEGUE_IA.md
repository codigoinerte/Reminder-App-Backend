# Desplegar el asistente IA en el VPS

Orden: **primero el backend, después la web**. El APK no se toca: la API solo agrega rutas.
Tiempo sin servicio: unos segundos al recrear cada contenedor. Evita los minutos en que haya
recordatorios programados.

Los comandos van en el VPS, dentro de la carpeta del backend (`cd ~/reminderapp-backend`, o donde esté).

## 1. Revisar antes de empezar

```bash
git status --short          # debe salir vacío: si hay cambios hechos en el VPS, detente
git log --oneline -1        # anota este commit: sirve para volver atrás
docker compose ps
free -m                     # el backend pasa a tener un tope de 512 MB (antes 256)
df -h /
```

## 2. Respaldar

```bash
umask 077
B=~/respaldo-antes-ia-$(date +%F-%H%M); mkdir -p "$B"
git rev-parse HEAD > "$B/commit.txt"
cp .env "$B/env.txt"
docker compose exec -T appdb pg_dump -U app reminders > "$B/reminders.sql"
docker compose exec -T evolution_db pg_dump -U evolution evolution > "$B/evolution.sql"
ls -la "$B"                 # los dos .sql deben tener tamaño mayor que 0
```

Contiene claves y la sesión de WhatsApp: no lo compartas.

## 3. Traer el código y construir (sin cortar el servicio)

```bash
git pull --ff-only
docker compose build backend
```

## 4. Variables

Una sola vez. Genera las claves en el propio VPS; **no copies las de tu instalación local**.

```bash
grep -q '^SECRETS_MASTER_KEY=.' .env && echo "YA EXISTE: no repitas este paso" || cat >> .env <<EOF

AI_ENABLED=true
SECRETS_MASTER_KEY=$(openssl rand -hex 32)
EVOLUTION_WEBHOOK_SECRET=$(openssl rand -hex 32)
AI_TRUST_LID_SELF_CHAT=false
AI_DEBUG=false
EOF
grep -cE '^(AI_ENABLED|SECRETS_MASTER_KEY|EVOLUTION_WEBHOOK_SECRET)=.' .env    # debe decir 3
```

Guarda `SECRETS_MASTER_KEY` en tu gestor de contraseñas. Si se pierde, habrá que volver a escribir las
API keys y subir los PDF.

## 5. Bloquear `/webhook` en Apache

Dentro del `<VirtualHost *:443>` (normalmente
`/etc/apache2/sites-available/reminderapp-le-ssl.conf`), antes de `ProxyPass`:

```apache
    <Location "/webhook">
        Require all denied
    </Location>
```

```bash
sudo apache2ctl configtest && sudo systemctl reload apache2
```

## 6. Migrar la base

Solo agrega tablas y columnas; el backend anterior sigue funcionando con ella.

```bash
docker compose run --rm --no-deps backend npm run migrate:prod
```

## 7. Recrear Evolution

Corrige la recepción de mensajes tras una desconexión y deja de guardar mensajes y claves en los
registros. Recrearlo también borra los registros anteriores de ese contenedor. La vinculación de
WhatsApp se conserva.

```bash
docker compose up -d --no-deps evolution
sleep 20
docker compose logs evolution 2>&1 | grep patch-baileys
```

Deben salir **tres** líneas `aplicado`, incluida `Utils/decode-wa-message.js: aplicado`. Solo si es así:

```bash
sed -i 's/^AI_TRUST_LID_SELF_CHAT=.*/AI_TRUST_LID_SELF_CHAT=true/' .env
```

Si alguna dice `no aplicable`, deja `false`: funcionará `/chat`, pero no `/startai`.

## 8. Actualizar el backend

```bash
docker compose up -d --no-deps backend
sleep 10
docker compose ps
docker compose logs --since 1m backend
```

## 9. Comprobar

```bash
D=https://reminderapp.tester.org.pe
curl -s $D/health; echo                                                        # {"ok":true}
curl -s -o /dev/null -w '%{http_code}\n' $D/ai/settings                         # 401
curl -s -o /dev/null -w '%{http_code}\n' -X POST $D/webhook/evolution           # 403 (lo corta Apache)
```

Con el **APK**: entrar, listar, crear un recordatorio para dentro de 3 minutos, comprobar que llega,
editarlo, pausarlo y borrarlo. **Si el APK falla, vuelve atrás (paso 11) antes de seguir.**

## 10. Publicar la web

Integrar `feature/asistente-ia` en `main` de `reminder-web`. Si Vercel está conectado a ese repositorio,
publica solo. Después, en la web:

1. Acepta los términos nuevos.
2. En **Asistente IA**, guarda tu API key, prueba la conexión y enciende.
3. Escribe `/ayuda` en tu propio chat. Si no contesta en un minuto, mira
   `docker compose logs --since 5m backend`.
4. Vuelve a configurar contactos, grupos y PDF: lo que tienes en tu instalación local no se copia.

**Un mismo WhatsApp en dos instalaciones:** si tu número sigue vinculado en la local con la IA encendida,
responderán las dos. Apaga la IA en la local.

## 11. Volver atrás

Para apagar solo la IA, sin deshacer nada más:

```bash
sed -i 's/^AI_ENABLED=.*/AI_ENABLED=false/' .env
docker compose up -d --no-deps backend
```

Para volver a la versión anterior (la base no necesita cambios):

```bash
git checkout "$(cat ~/respaldo-antes-ia-*/commit.txt | tail -1)"
docker compose up -d --build --no-deps backend
docker compose up -d --no-deps evolution
```

Para volver después a la versión nueva: `git checkout main`.
