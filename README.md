# Kyperum

Bot único de Discord para proteger y gestionar scripts. El proceso del bot puede desplegarse en Railway; conserva su integración con la API de Kyperum para datos y configuración.

## Variables de entorno del bot

Configura en Railway:

- `BOT_TOKEN`: token del único bot de Discord. Kyperum ejecuta una sola instancia.
- `API_BASE`: URL pública de la API/servidor Kyperum.
- `API_SECRET`: secreto compartido entre el bot y la API.
- `DISCORD_CLIENT_ID`: ID de la aplicación Discord (opcional si se usa el valor configurado por defecto).

El servicio de API también necesita acceso al mismo `BOT_TOKEN` (o `BOT_TOKEN_1`) para publicar los registros de ejecución en el canal de Discord creado por `/logs`.

El bot acepta `BOT_TOKEN_1` por compatibilidad, pero ignora `BOT_TOKEN_2`, `BOT_TOKEN_3` y `BOT_TOKEN_4`; solo inicia una instancia. Usa el comando de inicio `npm run start:bot` cuando el servidor/API se ejecute como servicio separado. El comando `npm start` existente conserva el modo combinado de servidor y bot.

Los comandos principales de Discord son `/panel`, `/rolebuyer`, `/generate-key`, `/logs` y `/cookiegame`. Discord no permite espacios ni mayúsculas en nombres de comandos slash, por eso `/Generate Key` se registra como `/generate-key`. `/logs` crea o reutiliza el canal `#kyperum-registro` y publica allí los registros de ejecución sin solicitar una webhook.

`/cookiegame` obliga a seleccionar un script y acepta una duración opcional de acceso para el ganador: `1m` (minutos), `1h` (horas), `1d` (días), `1mo` (meses) o `1y` (años). Sin duración, el acceso es permanente. El juego muestra una cuenta regresiva de 10 segundos; el primer usuario que pulse `🍪` recibe un loader directo sin key y el botón queda bloqueado.
