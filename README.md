# Tracker Relay

Linux client for [Minecraft Collaboration Tracker](https://tracker.mccollab.org/). It checks player counts every 30 seconds. If the tracker goes offline, the relay keeps measuring and sends the backlog when it reconnects.

## Before you install

Use Ubuntu 22.04+ or Debian 11+ on x86-64 or ARM64 with Bash, curl and systemd. The same installer works in either SSH session. Use your regular account if available.

| SSH account | Service | Program | History |
| --- | --- | --- | --- |
| Regular user | Your systemd user session | `~/.local/share/mccollab-standby` | `data/` in that directory |
| Root | Unprivileged systemd dynamic user | `/opt/mccollab-standby` | `/var/lib/mccollab-standby` |

Running the installer as root writes a system unit and stores its key under `/etc/mccollab-standby`. The service starts at boot. It uses [systemd credentials](https://manpages.debian.org/bullseye/systemd/systemd.exec.5.en.html#CREDENTIALS) and requires systemd 247 or newer. Renew with the same account to keep your queue.

- The installer copies a compatible Node.js 24 binary or downloads one from nodejs.org and checks its SHA-256.
- No inbound ports are needed. The tracker and the servers you check will see your public IP. Check your provider's traffic policy first.
- The installer lets you inspect the server list before you commit. DNS and Minecraft SRV records can change where a hostname points.
- Invited relays start with a fixed list. You can opt in to future public servers. On your own machine, sync is on by default and includes the full tracker list.
- Sync only changes the server list. Installing a new version of the relay or changing your choice requires running the installer again.
- The service requests a limit of 20% of one CPU and 256 MiB of memory. These limits depend on the controllers available to your systemd session.

## Check the installer

From a checkout you trust, use Node.js 24 and Bash. No npm install is needed.

```sh
node --test
node scripts/build.js
curl -qfsS --proto '=https' https://tracker.mccollab.org/sondas/instalar.sh -o dist/tracker.sh
cmp dist/install.sh dist/tracker.sh
```

Compare the printed SHA-256 with the one in your invitation. If the hashes or files differ, stop and check the version. The [installer](lib/probe-install.js) embeds the [client](scripts/standby.js), [status reader](lib/java-status.js), [menu](scripts/relay-menu.js) and [setup script](scripts/install-standby.sh) as plain text.

Run `bash dist/install.sh` in an interactive terminal. Paste your one-time code and press Enter. Use the arrow keys to browse, Space to toggle sync and Esc to go back. The final screen starts on **Volver**. Select **Instalar e iniciar** or **Renovar y reiniciar** and press Enter to confirm. Keep the invitation and `probe.env` private.

## What gets stored

Rounds start near seconds 00 and 30 of each minute. Each relay uses a small offset and checks servers in hostname order to spread out requests. The timestamp is the actual start of the round. Individual servers can reply several seconds later.

The relay sends the timestamp, server addresses, reported counts and queue length over HTTPS. A missing reply stays missing. It discards player names, descriptions and icons.

The regular check-in includes the machine's time and, if needed, a short status code for the tracker admin. The relay reports clock drift, an empty target list, local storage errors and repeated failures to read or upload. On a clean shutdown it tries to send one stop notice. System logs stay on the machine.

The service keeps confirmed readings in `standby.sqlite` in the history directory so they can be replayed after a restore. The archive grows over time. With 126 servers returning 10 KiB each, budget roughly 112 GB of incoming payload and 40 MiB of new history per 30 days, before network overhead.

## Manage the service

Use the commands below for a regular account. For a root installation omit `--user` in every command.

| Action | Command |
| --- | --- |
| Check status | `systemctl --user status mccollab-standby` |
| Inspect the unit | `systemctl --user cat mccollab-standby` |
| Stop | `systemctl --user disable --now mccollab-standby` |
| Resume | `systemctl --user enable --now mccollab-standby` |

For user installations only, check `loginctl show-user "$USER" -p Linger`. Enabling linger affects the whole account.

To uninstall, stop and disable the service. Remove `mccollab-standby.service` from `~/.config/systemd/user/` (regular user) or `/etc/systemd/system/` (root) and run `systemctl --user daemon-reload` or `systemctl daemon-reload` respectively. Ask the tracker admin to revoke the key. The program and history stay on disk.

[MIT](LICENSE) · [Minetrack license](LICENSE.minetrack)
