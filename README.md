# Kyperum

Bot único de Discord para proteger y gestionar scripts. El proceso del bot puede desplegarse en Railway; conserva su integración con la API de Kyperum para datos y configuración.

## Variables de entorno del bot

Configura en Railway:

- `BOT_TOKEN`: token del único bot de Discord. Kyperum ejecuta una sola instancia.
- `API_BASE`: URL pública de la API/servidor Kyperum.
- `API_SECRET`: secreto compartido entre el bot y la API.
- `MERCURY_API_KEY`: clave privada de Mercury para proteger con `minimum`, `standard` o `maximum`; nunca la guardes en el repositorio.
- `MERCURY_API_URL`: opcional; por defecto `https://getmercury.it/api/v1/obfuscate`.
- `DISCORD_CLIENT_ID`: ID de la aplicación Discord (opcional si se usa el valor configurado por defecto).

En `/obf`, el modo Mercury envía una sola fuente Lua/Luau de hasta 1 MB al servicio externo de Mercury. El destino se fija en `roblox`; el usuario solo elige el preset. Configura `MERCURY_API_KEY` como secreto del servidor (por ejemplo, en Railway) antes de usar este modo y no envíes código sensible a un servicio externo.

El servicio de API también necesita acceso al mismo `BOT_TOKEN` (o `BOT_TOKEN_1`) para publicar los registros de ejecución en el canal de Discord creado por `/logs`.

El bot acepta `BOT_TOKEN_1` por compatibilidad, pero ignora `BOT_TOKEN_2`, `BOT_TOKEN_3` y `BOT_TOKEN_4`; solo inicia una instancia. Usa el comando de inicio `npm run start:bot` cuando el servidor/API se ejecute como servicio separado. El comando `npm start` existente conserva el modo combinado de servidor y bot.

Los comandos principales de Discord son `/panel`, `/rolebuyer`, `/generate-key`, `/logs` y `/cookiegame`. Discord no permite espacios ni mayúsculas en nombres de comandos slash, por eso `/Generate Key` se registra como `/generate-key`. `/logs` crea o reutiliza el canal `#kyperum-registro` y publica allí los registros de ejecución sin solicitar una webhook.

`/cookiegame` obliga a seleccionar un script y acepta una duración opcional de acceso para el ganador: `1m` (minutos), `1h` (horas), `1d` (días), `1mo` (meses) o `1y` (años). Sin duración, el acceso es permanente. El juego muestra una cuenta regresiva de 10 segundos; el primer usuario que pulse `🍪` recibe un loader directo por token Cookie Access, sin key separada. Para accesos normales, el bot entrega explícitamente la key y el loader correspondiente.

## ExFuscator nativo

La entrega de scripts usa el motor nativo de `ExFuscator-main/ExFuscator` cuando existe el binario `exfuscator`. Sus presets incluyen VM/ExVM, cifrado de strings, codificación de números, renombrado, transformaciones de flujo, proxies, predicados opacos, data-flow masking, watermark e integridad. Los archivos menores de 500 KiB usan el preset nativo `light` para priorizar velocidad; desde 500 KiB se selecciona `light` para Mercury Mínimo, `medium` para Estándar y `maximum` para Máximo.

Compila el motor en un entorno con `g++` mediante:

```bash
npm run build:exfuscator
```

También puedes indicar una ruta absoluta con `EXFUSCATOR_BIN`. Si el binario no está disponible, el servidor conserva únicamente el VM JavaScript protegido como compatibilidad; nunca devuelve la fuente plana por un fallo de protección. El bootstrap de transporte no se pasa por ExFuscator porque debe permanecer ejecutable para autenticar, hacer HTTP y descargar el payload; el código Lua del usuario sí se protege con el motor completo antes de envolverlo en ese transporte.

La herramienta autenticada `/obf` acepta archivos `.lua`, `.luau`, `.txt` y proyectos `.zip` de hasta 50 MB. Para un ZIP, aplica el modo OBF seleccionado a cada fuente `.lua`/`.luau` (incluidos bootstrap y loaders), conserva el resto de archivos y sus rutas, y descarga un ZIP nuevo. Cada proyecto cuenta como una operación de la cuota OBF; el procesamiento valida las rutas y limita el tamaño y cantidad de entradas.

## Kyperum Auth — editor de Lua/Luau

El editor del dashboard incluye resaltado de sintaxis, números de línea, sangría, cierre y salto sobre delimitadores, sugerencias locales, búsqueda con resaltado de coincidencias, reemplazo individual/global, importación `.lua`/`.txt`, fullscreen y diagnósticos seleccionables. Sin configurar el compilador oficial, solo se muestra una comprobación estructural local; no se presenta como compilación completa.

Para habilitar la validación oficial en vivo, instala el binario `luau-compile` de [los releases oficiales de Luau](https://github.com/luau-lang/luau/releases) en el contenedor del servidor y déjalo en `PATH` o configura `LUAU_COMPILE_BIN` con su ruta absoluta. El servidor lo ejecuta con `--only-parse` y límites de tiempo/tamaño; devuelve errores de sintaxis con línea/columna y nunca ejecuta el script editado.

Para habilitar Kyperum Auth AI configura `OPENAI_API_KEY` como secreto del servidor. Opcionalmente, define `OPENAI_API_BASE` (por defecto `https://api.openai.com/v1`) y `KYPERUM_AUTH_AI_MODEL` (por defecto `gpt-4o-mini`). La clave nunca se envía al navegador; el código fuente se transmite al proveedor solo cuando la persona pulsa Analyze/Ask o envía una pregunta por voz. El navegador usa Web Speech API para reconocimiento y lectura de respuestas cuando está disponible; el micrófono requiere permiso del usuario y HTTPS. Si el navegador no lo soporta, se puede seguir usando el asistente por texto.

## Política de seguridad de fuentes

Las fuentes aportadas por usuarios se revisan en la validación del editor, al crear o editar scripts, antes de la obfuscación y también al entregar loaders, incluidos los scripts guardados antes de habilitar esta política. Se bloquean patrones comunes de ejecución dinámica (`loadstring`, `load`, `dofile`), descarga/solicitud HTTP, APIs típicas de executors y carga de módulos remotos por ID de asset. También se rechazan URLs de webhooks de Discord embebidas en el código para reducir la exposición accidental de credenciales.

La revisión se limita a código fuente del usuario. El loader que Kyperum genera para su propia entrega puede contener su mecanismo de carga y `loadstring`; ese texto generado no se inspecciona como fuente de usuario y no se elimina. Ninguna lista estática puede demostrar que un script sea seguro ni detectar todas las formas de ofuscación o comportamiento malicioso. La política puede bloquear usos legítimos de HTTP o APIs restringidas, así que revisa las reglas antes de enviar fuentes y no ejecutes código de terceros sin auditarlo. Ejecuta las pruebas con `npm test`.
