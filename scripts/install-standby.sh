#!/usr/bin/env bash
(
set +x
set +a
set -euo pipefail
umask 077
ulimit -c 0
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C

accent=''
reset=''
if [[ -t 1 && -t 2 && ! -v NO_COLOR ]]; then
  case ${TERM:-} in
    xterm*|screen*|tmux*|rxvt*|alacritty*|foot*|linux|ansi)
      accent=$'\033[1;36m'
      reset=$'\033[0m'
      ;;
  esac
fi

stage() { printf '\n  %s%s/3%s  %s\n' "$accent" "$1" "$reset" "$2"; }
row() { printf '       %-12s  %s\n' "$1" "$2"; }
die() { printf '  Error  %s\n' "$1" >&2; exit 1; }

# Keep activation files out of the checkout.
[[ ${work:-} == /tmp/mccollab-probe.???????? && $PWD == "$work" && -O $work && ! -L $work ]] ||
  die 'Usa el instalador completo. Este archivo solo es una parte del paquete.'

printf '\n  %sMinecraft Collaboration Tracker%s  /  Sonda de medición\n' "$accent" "$reset"
stage 1 'Preparación'

service=mccollab-standby
unit=$service.service
for file in scripts/standby.js lib/java-status.js; do
  [[ -f $file && ! -L $file ]] || die "Falta $file en el paquete."
done
for tool in systemctl curl flock stat sha256sum tar gzip getent; do
  command -v "$tool" >/dev/null || die "Falta $tool en este equipo."
done
[[ -d /run/systemd/system ]] || die 'Se requiere un sistema Linux con systemd.'

if (( EUID == 0 )); then
  app=/opt/$service
  config=/etc/$service
  state=/var/lib/$service
  unitDir=/etc/systemd/system
  ctl=(systemctl)
  command -v install >/dev/null || die 'Falta install en este equipo.'
  if [[ -e /opt || -L /opt ]]; then
    [[ -d /opt && ! -L /opt && -O /opt ]] || die 'Directorio /opt no válido.'
    mode=$(stat -c %a /opt)
    (( (8#$mode & 8#22) == 0 && (8#$mode & 1) )) || die 'El servicio necesita acceder a /opt sin que otras cuentas puedan modificarlo.'
  fi
else
  [[ ! -d /opt/$service || ! -d /etc/$service ]] ||
    die 'Existe una sonda de sistema. Para renovarla, usa su cuenta de administrador y su mismo identificador.'
  [[ $HOME == /* && $HOME != / && $HOME != *'*'* && $(getent passwd "$EUID" | cut -d: -f6) == "$HOME" ]] ||
    die 'Abre una sesión con tu propia cuenta de usuario.'
  app=$HOME/.local/share/$service
  config=$app
  state=$app/data
  unitDir=$HOME/.config/systemd/user
  ctl=(systemctl --user)
fi
version=$("${ctl[@]}" show -p Version --value 2>/dev/null) ||
  die 'No hay una sesión de systemd disponible. Conéctate por SSH con tu usuario o con root.'
if (( EUID == 0 )); then
  [[ $version =~ ^([0-9]+) && ${BASH_REMATCH[1]} -ge 247 ]] || die 'La instalación de sistema requiere systemd 247 o posterior.'
fi

for dir in "$app" "$config" "$unitDir"; do
  if [[ ! -e $dir && ! -L $dir ]]; then continue; fi
  [[ ! -L $dir && -d $dir && -O $dir && -w $dir ]] || die 'Directorio de instalación no válido.'
  mode=$(stat -c %a "$dir")
  (( (8#$mode & 8#22) == 0 )) || die 'Otra cuenta puede modificar el directorio de instalación.'
done
[[ ! -e $config || $(stat -c %a "$config") == 700 ]] || die 'El directorio privado de la sonda debe tener permisos 0700.'
for file in "$app/scripts" "$app/lib" "$config/probe-id" "$config/probe.env" "$unitDir/$unit"; do
  [[ ! -L $file ]] || die 'Enlace simbólico inesperado en la instalación.'
done
if [[ ! -f $config/probe-id && ( -e $config/probe.env || -e $state/standby.sqlite || -e $unitDir/$unit ) ]]; then
  die 'Hay una sonda sin identidad verificable. Se conserva sin cambios.'
fi
if (( EUID == 0 )); then
  if [[ -f $config/probe-id ]]; then
    [[ -d $app/scripts && -d $app/lib && -f $unitDir/$unit ]] ||
      die 'La instalación de sistema está incompleta. Se conserva sin cambios.'
  else
    [[ ! -e $state && ! -L $state && ! -e /var/lib/private/$service && ! -e $app/node ]] ||
      die 'Ya existe una instalación sin identificar. Se conserva sin cambios.'
    if getent passwd "$service" >/dev/null || getent group "$service" >/dev/null; then
      die 'Ya existe una cuenta o un grupo con el nombre de la sonda.'
    fi
  fi
else
  [[ ! -L $state ]] || die 'El directorio de la cola no puede ser un enlace.'
  [[ ! -e $state || ( -O $state && -w $state && $(stat -c %a "$state") == 700 ) ]] || die 'La cola debe ser privada.'
fi

node24() {
  local mode
  [[ -f $1 && -x $1 && ! -L $1 && ( -O $1 || $(stat -c %u "$1") == 0 ) ]] || return 1
  mode=$(stat -c %a "$1")
  (( (8#$mode & 8#22) == 0 )) || return 1
  env -i PATH="$PATH" "$1" --permission --no-warnings -e '
    if (process.versions.node.split(".")[0] !== "24") process.exit(1)
    new (require("node:sqlite").DatabaseSync)(":memory:").close()
    require("node:dns")
    require("node:net")
  ' >/dev/null 2>&1
}

node=
for candidate in /usr/bin/node /usr/local/bin/node "$app/node"; do
  if node24 "$candidate"; then node=$candidate; break; fi
done
if [[ -z $node ]]; then
  # https://nodejs.org/en/blog/release/v24.24.0
  version=v24.24.0
  case "$(uname -m)" in
    x86_64) arch=x64; hash=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937 ;;
    aarch64) arch=arm64; hash=b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8 ;;
    *) die 'Se requiere Node.js 24 o Linux de 64 bits para x86-64 o ARM64.' ;;
  esac
  printf '       Descargando Node.js 24 para la sonda y verificando su SHA-256...\n'
  archive=node-$version-linux-$arch
  curl -qfsS --proto '=https' --tlsv1.2 --retry 2 --connect-timeout 15 --max-time 180 \
    "https://nodejs.org/dist/$version/$archive.tar.gz" -o node.tar.gz
  printf '%s  node.tar.gz\n' "$hash" | sha256sum --check --status ||
    die 'El SHA-256 del paquete de Node.js no coincide.'
  tar -xOzf node.tar.gz "$archive/bin/node" > node
  chmod 0700 node
  node=$PWD/node
  node24 "$node" || die 'No se pudo ejecutar Node.js 24 con SQLite. Si /tmp usa noexec, necesitas Node.js 24 ya disponible en el equipo.'
fi
env -i PATH="$PATH" "$node" --check scripts/standby.js
env -i PATH="$PATH" "$node" --check lib/java-status.js

write_unit() {
  cat <<'UNIT'
[Unit]
Description=Minecraft Collaboration standby probe

[Service]
Type=exec
Environment=TRACKER_ORIGIN=https://tracker.mccollab.org
Environment=UV_THREADPOOL_SIZE=4
UnsetEnvironment=TRACKER_PROBE_KEY NODE_OPTIONS NODE_PATH
UNIT
  if (( EUID != 0 )); then
    cat <<'UNIT'
WorkingDirectory=%h/.local/share/mccollab-standby
Environment=PROBE_DATA_DIR=%h/.local/share/mccollab-standby/data
ExecStart=%h/.local/share/mccollab-standby/node --permission --allow-fs-read=%h/.local/share/mccollab-standby --allow-fs-write=%h/.local/share/mccollab-standby/data --env-file=./probe.env scripts/standby.js
UNIT
  else
    cat <<'UNIT'
DynamicUser=yes
User=mccollab-standby
WorkingDirectory=/opt/mccollab-standby
StateDirectory=mccollab-standby
StateDirectoryMode=0700
LoadCredential=probe.env:/etc/mccollab-standby/probe.env
Environment=PROBE_DATA_DIR=/var/lib/mccollab-standby
ExecStart=/opt/mccollab-standby/node --permission --allow-fs-read=/opt/mccollab-standby --allow-fs-read=/var/lib/mccollab-standby --allow-fs-write=/var/lib/mccollab-standby --allow-fs-read=${CREDENTIALS_DIRECTORY}/probe.env --env-file=${CREDENTIALS_DIRECTORY}/probe.env scripts/standby.js
CapabilityBoundingSet=
ProtectSystem=strict
ProtectHome=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
RestrictNamespaces=yes
RestrictRealtime=yes
UNIT
  fi
  cat <<'UNIT'
Restart=on-failure
RestartSec=10
TimeoutStopSec=30
Nice=10
CPUWeight=20
CPUQuota=20%
IOWeight=20
MemoryHigh=160M
MemoryMax=256M
TasksMax=48
UMask=0077
LimitCORE=0
NoNewPrivileges=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
RestrictSUIDSGID=yes
LockPersonality=yes

[Install]
UNIT
  if (( EUID == 0 )); then echo 'WantedBy=multi-user.target'; else echo 'WantedBy=default.target'; fi
}
write_unit > "$unit"

cat > configure.cjs <<'NODE'
const fs = require('node:fs')
const { join } = require('node:path')
const { isIP } = require('node:net')
const { publicIP } = require('./scripts/standby.js')
const { randomUUID } = require('node:crypto')
const [, , app, config, unit, action] = process.argv
const system = process.getuid() === 0
const identity = join(config, 'probe-id')
const regular = system ? 0o644 : 0o600

function fields (object, keys) {
  return object && typeof object === 'object' && !Array.isArray(object) &&
    Object.keys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key))
}

function validServer (server) {
  if (!fields(server, ['ip', 'type']) && !fields(server, ['ip', 'type', 'port'])) return false
  const { ip, type, port } = server
  if (typeof ip !== 'string' || ip.length > 253 || !['PC', 'PE'].includes(type)) return false
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) return false
  if (isIP(ip)) return publicIP(ip, type === 'PE')
  return /\.[a-z][a-z0-9-]*$/i.test(ip) && !/\.(localhost|local|internal|home\.arpa)$/i.test(ip) &&
    ip.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
}

function validate (data, claim) {
  const keys = claim ? ['id', 'credential', 'servers'] : ['id', 'servers']
  if (!fields(data, keys)) throw new Error()
  const { id, credential, servers } = data
  if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id) ||
      (claim && (typeof credential !== 'string' || !/^[0-9a-f]{64}$/.test(credential))) ||
      !Array.isArray(servers) || !servers.length || servers.length > 250 ||
      !servers.every(validServer) || new Set(servers.map(s => s.ip.toLowerCase())).size !== servers.length) throw new Error()
}

function destination ({ ip, port, type }) {
  const host = isIP(ip) === 6 ? '[' + ip + ']' : ip
  return host + ':' + (port ?? (type === 'PE' ? 19132 : 25565)) + ' (' + type + ')'
}

function replace (file, mode, content, source) {
  const temp = file + '.' + randomUUID()
  try {
    if (source) fs.copyFileSync(source, temp, fs.constants.COPYFILE_EXCL)
    else fs.writeFileSync(temp, content, { flag: 'wx', mode: 0o600, flush: true })
    fs.chmodSync(temp, mode)
    fs.renameSync(temp, file)
  } finally {
    fs.rmSync(temp, { force: true })
  }
}

const mismatch = new Error('La identidad de la sonda no coincide. Se conservan la instalación y la cola originales.')
function configure () {
  const preview = JSON.parse(fs.readFileSync('preview.json', 'utf8'))
  validate(preview, false)
  const { id } = preview
  const allowed = new Set(preview.servers.map(destination))
  const current = fs.lstatSync(identity, { throwIfNoEntry: false })
  if (current) {
    if (!current.isFile() || current.uid !== process.getuid() || (current.mode & 0o077) ||
        current.size !== 33 || fs.readFileSync(identity, 'utf8') !== id + '\n') throw mismatch
  }

  if (action === 'preview') {
    const options = { flag: 'wx', mode: 0o600 }
    fs.writeFileSync('targets', [...allowed].sort().join('\n') + '\n', options)
    fs.writeFileSync('claim-header', 'X-Probe-Id: ' + id + '\n', options)
    return
  }
  if (action !== 'claim') throw new Error()
  const data = JSON.parse(fs.readFileSync('enrollment.json', 'utf8'))
  validate(data, true)
  const { credential, servers } = data
  if (data.id !== id || !servers.every(s => allowed.has(destination(s)))) throw mismatch
  if (!current) fs.writeFileSync(identity, id + '\n', { flag: 'wx', mode: 0o600, flush: true })
  for (const dir of ['scripts', 'lib']) {
    const dest = join(app, dir)
    if (!fs.existsSync(dest)) fs.mkdirSync(dest, { mode: 0o700 })
    const info = fs.lstatSync(dest)
    if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o022)) throw new Error()
    if (system && !current) fs.chmodSync(dest, 0o755)
  }
  const binary = join(app, 'node')
  if (process.execPath !== binary) replace(binary, system ? 0o755 : 0o700, null, process.execPath)
  for (const file of ['scripts/standby.js', 'lib/java-status.js']) replace(join(app, file), regular, null, file)
  replace(join(app, 'servers.json'), regular, JSON.stringify(servers) + '\n')
  // Preserve the existing system unit and its state directory on renewal.
  if (!system || !current) replace(unit, regular, null, 'mccollab-standby.service')
  replace(join(config, 'probe.env'), 0o600, 'TRACKER_PROBE_KEY=' + credential + '\n')
}

try {
  configure()
} catch (error) {
  console.error(error === mismatch ? mismatch.message : 'No se pudo validar o instalar la configuración de la sonda.')
  process.exitCode = 1
}
NODE

configure() {
  env -i PATH="$PATH" "$node" --no-warnings configure.cjs "$app" "$config" "$unitDir/$unit" "$1"
}

post() {
  local output=$1
  shift
  printf '%s' "$token" | curl -qfsS --proto '=https' --max-time 30 --max-filesize 131072 \
    --data-binary @- "$@" https://tracker.mccollab.org/api/standby/install -o "$output"
}

headers=()
if [[ -f $config/probe-id ]]; then
  [[ $(stat -c '%u:%a:%s' "$config/probe-id") == "$EUID:600:33" ]] || die 'Identidad local no válida.'
  IFS= read -r probeId < "$config/probe-id" || die 'Identidad local no válida.'
  [[ $probeId =~ ^[0-9a-f]{32}$ ]] || die 'Identidad local no válida.'
  printf 'X-Probe-Id: %s\n' "$probeId" > previous-header
  headers=(-H @previous-header)
fi
unset token
IFS= read -rsp '       Código de instalación (oculto)  ' token </dev/tty || die 'Se necesita una terminal interactiva.'
printf '\n' >&2
token=${token,,}
[[ $token =~ ^[0-9a-f]{32}$ ]] || die 'El código debe tener 32 caracteres hexadecimales.'
post preview.json -H 'X-Probe-Preview: 1' "${headers[@]}" ||
  die 'No se pudo consultar la invitación. Comprueba el código, la sonda y la conexión.'
configure preview

{
  stage 2 'Alcance de la sonda'
  row Destinos "$(wc -l < targets)"
  row Frecuencia '2 rondas por minuto'
  row Datos 'Recuentos, hora de la máquina y estado de la sonda. No se envían logs.'
  row Archivo "$state"
  if (( EUID == 0 )); then
    row Servicio 'De sistema, sin privilegios. Arranca al encender la máquina.'
    row Programa "$app"
    row Clave "$config/probe.env"
  else
    row Servicio 'De usuario'
  fi

  printf '\n       %s\n' 'El histórico local se conserva sin caducidad, incluso al parar la sonda.'
  printf '       %s\n' 'El tracker y los destinos verán tu IP pública.' \
    'Los pings pueden causar bloqueos de IP. Revisa las normas de tu hosting.'

  printf '\n'
  IFS= read -rp '       ¿Ver la lista de destinos? [s/N] ' inspect || exit 1
  case $inspect in
    s|S|si|sí|Sí|SI|SÍ)
      printf '\n       %3s  %s  %s\n' '#' 'Tipo' 'Dirección y puerto'
      index=0
      while read -r address kind; do
        printf '       %3d  %-4s  %s\n' "$((++index))" "${kind:1:2}" "$address"
      done < targets
      printf '\n'
      ;;
  esac
  IFS= read -rp '       Escribe SI para instalar y arrancar la sonda  ' answer || answer=
  case $answer in
    SI|SÍ|si|sí|Si|Sí) ;;
    *) printf '       Instalación cancelada. El código no se ha consumido.\n'; exit 0 ;;
  esac
} </dev/tty >/dev/tty

stage 3 'Activación'
if (( EUID == 0 )); then
  if [[ ! -f previous-header ]]; then
    install -d -m 0755 "$app"
    install -d -m 0700 "$config"
  fi
else
  mkdir -p -- "$app" "$unitDir" "$state"
fi
exec 9<"$app"
flock -n 9 || die 'Ya hay una instalación en curso.'
if [[ -f $config/probe-id && ! -f previous-header ]]; then die 'Se ha instalado otra sonda en este equipo. Vuelve a comprobar su identidad.'; fi
post enrollment.json -H @claim-header || die 'No se pudo canjear el código. Comprueba su vigencia y la conexión.'
unset token
configure claim || die 'Solicita una invitación nueva antes de volver a intentarlo.'

if (( EUID != 0 )) || [[ ! -f previous-header ]]; then
  "${ctl[@]}" daemon-reload
  "${ctl[@]}" --quiet enable "$unit"
fi
"${ctl[@]}" restart "$unit"
sleep 1
"${ctl[@]}" is-active --quiet "$unit" ||
  die "La sonda se instaló, pero el servicio no está activo. Consulta ${ctl[*]} status $unit."
printf '       %sSonda instalada.%s\n\n' "$accent" "$reset"
row Estado "${ctl[*]} status $unit"
row Detener "${ctl[*]} disable --now $unit"
row Reactivar "${ctl[*]} enable --now $unit"
if (( EUID != 0 )) && [[ $(loginctl show-user "$EUID" -p Linger --value 2>/dev/null || true) != yes ]]; then
  printf '\n       %s\n' 'Opcional. Mantiene activos los servicios de tu cuenta sin iniciar sesión.'
  row Autoarranque 'loginctl enable-linger "$USER"'
fi
)
