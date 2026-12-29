# Tracker Relay

Linux client for [Minecraft Collaboration Tracker](https://tracker.mccollab.org/). It checks Minecraft Java player counts every 30 seconds. If the tracker goes offline, the relay keeps measuring and sends the backlog when it reconnects.

## Before you install

Use Ubuntu 22.04+ or Debian 11+ on x86-64 or ARM64 with Bash, curl and systemd. The same installer works in either SSH session. Use your regular account if available.

| SSH account | Service | Program | History |
| --- | --- | --- | --- |
| Regular user | Your systemd user session | `~/.local/share/mccollab-standby` | `data/` in that directory |
| Root | Unprivileged systemd dynamic user | `/opt/mccollab-standby` | `/var/lib/mccollab-standby` |

Running the installer as root writes a system unit and stores its key under `/etc/mccollab-standby`. The service starts at boot. It uses [systemd credentials](https://manpages.debian.org/bullseye/systemd/systemd.exec.5.en.html#CREDENTIALS) and requires systemd 247 or newer. Renew with the same account to keep your queue.

- The installer copies a compatible Node.js 24 binary or downloads one from nodejs.org and checks its SHA-256.
- No inbound ports are needed. The tracker and the servers you check will see your public IP. Check your provider's traffic policy first.
- You can inspect the destinations before confirming. The tracker can pause checks but cannot add targets to the list you accepted. DNS and Minecraft SRV records can change where a hostname points.
- The relay has no auto-updater or remote shell. Updating it or adding a server requires running the installer again.
- The service requests a limit of 20% of one CPU and 256 MiB of memory. These limits depend on the controllers available to your systemd session.

## Check the installer

From a checkout you trust, use Node.js 24 and Bash. No npm install is needed.

```sh
node --test
node scripts/build.js
curl -qfsS --proto '=https' https://tracker.mccollab.org/sondas/instalar.sh -o dist/tracker.sh
cmp dist/install.sh dist/tracker.sh
```

Compare the printed SHA-256 with the one in your invitation. If the hashes or files differ, stop and check the version. The [installer](lib/probe-install.js) embeds the [client](scripts/standby.js), [status reader](lib/java-status.js) and [setup script](scripts/install-standby.sh) as plain text.

After review, run `bash dist/install.sh` from a terminal. Paste your one-time code at the hidden prompt, review the server list and type `SI` to confirm. Keep the invitation and `probe.env` private.

## What gets stored

Each round records the start time, server addresses and reported player counts. A missing reply stays missing. The relay sends these readings and the queue length over HTTPS. It discards player names, descriptions and icons.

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
