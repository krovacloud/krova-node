// The remote scripts below are plain POSIX sh, taken raw: a backslash reaches the Cube as written
// and needs no doubling, and `@{` stands for `${` (a template literal would read `${` as its own).
// A `${...}` in the text is a real interpolation, of a constant such as an exit code, and is
// inserted as it is.
export function sh(strings: TemplateStringsArray, ...values: (string | number)[]): string {
  let out = "";
  strings.raw.forEach((part, i) => {
    out += part.replaceAll("@{", "${");
    if (i < values.length) out += String(values[i]);
  });
  return out;
}

/**
 * The shell the Cube runs to deliver a process's exit webhook, after the wrapper has written `exit`:
 * `sh -c "$HOOK_SENDER" krova-hook <process dir> "1 5 25"`.
 *
 * ⛔ Byte for byte the same text as `HOOK_SENDER` in krova-python (`krova/_hook_script.py`), so a
 * process started by either SDK delivers the same way, and the tests of both pin the same SHA-256
 * ({@link HOOK_SENDER_SHA256}). Change it in both repos together, or not at all.
 *
 * It needs plain POSIX sh plus `stat`, `cut`, `sed`, `grep`, `tail`, `uname`, `date`, and for a signed
 * delivery `od` and `sha256sum`, and one of `curl`, GNU `wget` (`wget --version` must say GNU Wget) or
 * `python3`; nothing is installed on the Cube. It does nothing unless the directory has `hook.log` (a
 * hook was asked for) and `hook.url`. It reads the exit code from `exit` and the signal from `signal`
 * (the last one `kill` requested), POSTs the JSON body, retries on anything but a 2xx (3 attempts in
 * all, waiting the first two numbers of the backoff, 10 s each, never following a redirect; curl runs
 * with `-q -g`, so no `~/.curlrc` and no URL globbing; wget and python3 run under `timeout 12` when
 * `timeout` exists), and logs each attempt to `hook.log` as
 * `attempt=<n> tool=<tool> status=<code or -> at=<epoch>`, ending with `gave_up at=<epoch>` if none
 * succeeded. With a `hook` secret file and no `od`, `sha256sum` or `date`, it sends nothing and writes
 * `attempt=1 tool=none status=- at=<epoch> reason=missing_<tool>` (the first one missing, `at=0` if
 * there is no `date`) and then `gave_up at=<epoch>`. With no HTTP tool it writes `tool=none` and
 * `gave_up`. When it is done, delivered or not, it deletes `hook` (the secret) and `hook.url`;
 * `hook.log` stays.
 *
 * The signature is the one Krova's own webhooks carry and `@krovacloud/webhook` verifies:
 * `X-Krova-Signature: t=<unix seconds>,v1=<hex>`, with v1 = HMAC_SHA256(secret, "<t>." + body). The
 * HMAC is built by hand from `sha256sum`, reading the secret from its file, because every ready-made
 * HMAC tool wants the key on its command line, where `ps` would show it. Only the timestamp and raw
 * body are signed: the `X-Krova-Event` and `X-Krova-Delivery` headers are informational and not
 * covered by the signature, so receivers use the body's signed `type` and `processId` fields.
 */
export const HOOK_SENDER = sh`
hex_to_esc() {
  rest=$1
  esc=
  while [ -n "$rest" ]; do
    pair=@{rest%"@{rest#??}"}
    rest=@{rest#??}
    esc="$esc$(printf '\\%03o' "0x$pair")"
  done
  printf '%s' "$esc"
}
hmac_hex() {
  set -- "$1" "$2" $(od -An -v -tu1 < "$1")
  keyfile=$1
  msg=$2
  shift 2
  if [ "$#" -gt 64 ]; then
    kesc=
    for b in "$@"; do kesc="$kesc$(printf '\\%03o' "$b")"; done
    khex=$(printf "$kesc" | sha256sum | cut -d' ' -f1)
    set --
    rest=$khex
    while [ -n "$rest" ]; do
      pair=@{rest%"@{rest#??}"}
      rest=@{rest#??}
      set -- "$@" "$((0x$pair))"
    done
  fi
  ipad=
  opad=
  n=0
  while [ "$n" -lt 64 ]; do
    if [ "$#" -gt 0 ]; then b=$1; shift; else b=0; fi
    ipad="$ipad$(printf '\\%03o' "$((b ^ 54))")"
    opad="$opad$(printf '\\%03o' "$((b ^ 92))")"
    n=$((n + 1))
  done
  inner=$({ printf "$ipad"; cat "$msg"; } | sha256sum | cut -d' ' -f1)
  iesc=$(hex_to_esc "$inner")
  { printf "$opad"; printf "$iesc"; } | sha256sum | cut -d' ' -f1
}

d=$1
backoff=$2
[ -f "$d/hook.log" ] || exit 0
[ -s "$d/hook.url" ] || exit 0
url=$(cat "$d/hook.url")
id=@{d##*/}

finish() { rm -f "$d/hook" "$d/hook.url" "$d/hook.body" "$d/hook.msg"; }

if [ -f "$d/hook" ]; then
  for need in od sha256sum date; do
    if ! command -v "$need" >/dev/null 2>&1; then
      now=$(date +%s 2>/dev/null)
      case "$now" in "" | *[!0-9]*) now=0 ;; esac
      printf 'attempt=1 tool=none status=- at=%s reason=missing_%s\n' "$now" "$need" >> "$d/hook.log"
      printf 'gave_up at=%s\n' "$now" >> "$d/hook.log"
      finish
      exit 0
    fi
  done
fi

json_str() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }
iso() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null; }
quote_or_null() { if [ -n "$1" ]; then printf '"%s"' "$1"; else printf null; fi; }

code=
[ -f "$d/exit" ] && code=$(cat "$d/exit")
case "$code" in "" | *[!0-9]*) code=null ;; esac
signal=
[ -f "$d/signal" ] && signal=$(cat "$d/signal")
case "$signal" in *[!A-Z0-9]*) signal= ;; esac
name=
[ -f "$d/name" ] && name=$(cat "$d/name")
if [ -n "$name" ]; then namejson="\"$(json_str "$name")\""; else namejson=null; fi
host=$(cat /proc/sys/kernel/hostname 2>/dev/null || uname -n)
started=$(stat -c %Y "$d/pid" 2>/dev/null)
exited=$(stat -c %Y "$d/exit" 2>/dev/null)
startedjson=null
[ -n "$started" ] && startedjson=$(quote_or_null "$(iso "$started")")
exitedjson=null
[ -n "$exited" ] && exitedjson=$(quote_or_null "$(iso "$exited")")

body="$d/hook.body"
(
  umask 077
  printf '{"type":"process.exited","processId":"%s","name":%s,"exitCode":%s,"signal":%s' \
    "$id" "$namejson" "$code" "$(quote_or_null "$signal")" > "$body"
  printf ',"startedAt":%s,"exitedAt":%s,"cubeHostname":"%s"}' \
    "$startedjson" "$exitedjson" "$(json_str "$host")" >> "$body"
)

sig=
if [ -f "$d/hook" ]; then
  t=$(date +%s)
  ( umask 077; printf '%s.' "$t"; cat "$body" ) > "$d/hook.msg"
  sig="t=$t,v1=$(hmac_hex "$d/hook" "$d/hook.msg")"
fi

if command -v curl >/dev/null 2>&1; then tool=curl
elif command -v wget >/dev/null 2>&1 && wget --version 2>&1 | grep -q 'GNU Wget'; then tool=wget
elif command -v python3 >/dev/null 2>&1; then tool=python3
else tool=none
fi

limit=
command -v timeout >/dev/null 2>&1 && limit="timeout 12"

post() {
  case "$tool" in
    curl)
      set -- -q -sS -g -o /dev/null -w '%{http_code}' --max-time 10 -X POST \
        -H 'Content-Type: application/json' -H 'X-Krova-Event: process.exited' \
        -H "X-Krova-Delivery: $id" -H 'User-Agent: krova-process-hook' --data-binary "@$body"
      [ -n "$sig" ] && set -- "$@" -H "X-Krova-Signature: $sig"
      curl "$@" "$url" 2>/dev/null
      ;;
    wget)
      set -- -nv -S -O /dev/null --max-redirect=0 --timeout=10 --tries=1 \
        --header='Content-Type: application/json' --header='X-Krova-Event: process.exited' \
        --header="X-Krova-Delivery: $id" --user-agent='krova-process-hook' --post-file="$body"
      [ -n "$sig" ] && set -- "$@" --header="X-Krova-Signature: $sig"
      $limit wget "$@" "$url" 2>&1 | grep -o 'HTTP/[0-9.]* [0-9][0-9][0-9]' | tail -n 1 | cut -d' ' -f2
      ;;
    python3)
      $limit python3 -c '
import sys
import urllib.error
import urllib.request

url, body_path, delivery, signature = sys.argv[1:5]


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


with open(body_path, "rb") as handle:
    data = handle.read()
request = urllib.request.Request(url, data=data, method="POST")
request.add_header("Content-Type", "application/json")
request.add_header("X-Krova-Event", "process.exited")
request.add_header("X-Krova-Delivery", delivery)
request.add_header("User-Agent", "krova-process-hook")
if signature:
    request.add_header("X-Krova-Signature", signature)
try:
    print(urllib.request.build_opener(NoRedirect).open(request, timeout=10).status)
except urllib.error.HTTPError as error:
    print(error.code)
except Exception:
    print("-")
' "$url" "$body" "$id" "$sig" 2>/dev/null
      ;;
  esac
}

n=1
while :; do
  status=
  [ "$tool" = none ] || status=$(post)
  case "$status" in [1-5][0-9][0-9]) ;; *) status=- ;; esac
  now=$(date +%s)
  printf 'attempt=%s tool=%s status=%s at=%s\n' "$n" "$tool" "$status" "$now" >> "$d/hook.log"
  case "$status" in 2??) break ;; esac
  if [ "$n" -ge 3 ] || [ "$tool" = none ]; then
    printf 'gave_up at=%s\n' "$(date +%s)" >> "$d/hook.log"
    break
  fi
  pause=$(printf '%s' "$backoff" | cut -d' ' -f"$n")
  sleep "@{pause:-1}"
  n=$((n + 1))
done
finish
`;

/**
 * The two lines the wrapper puts in front of the user's command, so the shell that runs it (`sh -c`;
 * dash does not exec it, so it sits between the wrapper and the program) does not die from a signal
 * that is meant for the program. `sh -c "$PRELUDE\n$command"`.
 *
 * The signals the wrapper traps for itself (USR1 USR2 ALRM PIPE ABRT FPE ILL SEGV) get a no-op trap in
 * that shell too, so it stays until the program is done and reports the program's real status, while
 * the program receives the signal as usual (a trapped signal is reset to its default in children, and a
 * program that installs its own handler keeps it). TERM and INT make it `exit $?` instead, which runs
 * once the program it is waiting for has ended: a shell loop is still stopped by TERM, a program that
 * handles TERM gracefully is waited for and its own exit status is reported, and one that ignores TERM
 * keeps running and keeps being tracked. `\$?` is escaped so that it is read when the trap runs.
 *
 * ⛔ Shared with krova-python (SHA-256 {@link COMMAND_PRELUDE_SHA256}): put these exact lines in front of
 * the command in its wrapper too.
 */
export const COMMAND_PRELUDE = sh`trap : USR1 USR2 ALRM PIPE ABRT FPE ILL SEGV
trap "exit \$?" TERM INT`;

/** SHA-256 of {@link COMMAND_PRELUDE}, hex. */
export const COMMAND_PRELUDE_SHA256 =
  "513ce65bad1c2082868bab7705e335b1f1d3c8c4db7c5ec6b3382497369a4b0c";

/** The backoff the sender takes as its second argument: seconds to wait after a failed attempt (the third is never used). */
export const HOOK_BACKOFF = "1 5 25";

/** SHA-256 of {@link HOOK_SENDER}, hex. krova-python pins the same value for its copy. */
export const HOOK_SENDER_SHA256 =
  "5ef1931fb8fa904af26964ad00d4335ce25a0363dc92107c44786cc7d70f0e4b";
