# Tracker Relay

Linux client for [Minecraft Collaboration Tracker](https://tracker.mccollab.org/). It checks Minecraft Java player counts every 30 seconds. If the tracker goes offline, the relay keeps measuring and sends the backlog when it reconnects.

## Before you install

Use a regular user account on Ubuntu 22.04+ or Debian 11+ with Bash, curl and a working systemd user session. The installer supports x86-64 and ARM64. It copies a compatible Node.js 24 binary or downloads one from nodejs.org and checks its SHA-256.

- No sudo or inbound ports. The tracker and the servers you check will see your public IP. Check your provider's traffic policy first.
- You can inspect the destinations before confirming. The tracker can pause checks but cannot add targets to the list you accepted. DNS and Minecraft SRV records can change where a hostname points.
- The relay has no auto-updater or remote shell. Updating it or adding a server requires running the installer again.
- The user service requests a limit of 20% of one CPU and 256 MiB of memory. These limits depend on the controllers available to your systemd session.

## Check the installer

From a checkout you trust, use Node.js 24 and Bash. No npm install is needed.

```sh
node --test
node scripts/build.js
curl -qfsS --proto '=https' https://tracker.mccollab.org/sondas/instalar.sh -o dist/tracker.sh
cmp dist/install.sh dist/tracker.sh
```

Compare the printed SHA-256 with the one in your invitation. If the hashes or files differ, stop and check the version. The [installer](lib/probe-install.js) embeds the [client](scripts/standby.js), [status reader](lib/java-status.js) and [setup script](scripts/install-standby.sh) as plain text.

The earlier installer (`b5b9c82e108b5a9ec6fcd5825197a803597de1012fe0d9c34f673e630dd9d667`) has the same JavaScript files but predates the CPU quota and the check on the temporary directory.

After review, run `bash dist/install.sh` from a terminal. Paste your one-time code at the hidden prompt, review the server list and type `SI` to confirm. Keep the invitation and `probe.env` private.

## What gets stored

Each round records the start time, server addresses and reported player counts. A missing reply stays missing. The relay sends these readings and the queue length over HTTPS. It discards player names, descriptions and icons.

The service keeps confirmed readings in `~/.local/share/mccollab-standby/data/standby.sqlite` so they can be replayed after a restore. The archive grows over time. With 126 servers returning 10 KiB each, budget roughly 112 GB of incoming payload and 40 MiB of new history per 30 days, before network overhead.

## Manage the service

| Action | Command |
| --- | --- |
| Check status | `systemctl --user status mccollab-standby` |
| Inspect the unit | `systemctl --user cat mccollab-standby` |
| Stop | `systemctl --user disable --now mccollab-standby` |
| Resume | `systemctl --user enable --now mccollab-standby` |

To keep user services running after logout, check `loginctl show-user "$USER" -p Linger`. Enabling linger affects the whole account.

To uninstall, stop and disable the service, remove `~/.config/systemd/user/mccollab-standby.service` and run `systemctl --user daemon-reload`. Ask the tracker admin to revoke the key. The local directory and its history stay on disk.

[MIT](LICENSE) · [Minetrack license](LICENSE.minetrack)
