# OpenBot Private

OpenBot Private runs the desktop and Magpie on your computer. A server that you control runs the account service and Signal. The desktop connects to them through an SSH tunnel. The private desktop stores conversation history in its own SQLite database. The server stores account records, host registrations and signing keys.

## Build

Use Node.js 24 and Bun 1.4.2 on the build computer. From the repository root, run:

```sh
bun install --frozen-lockfile
bun run build
bun run private:server:build
```

On Windows, if Bun cannot apply a package patch across drives, set `BUN_INSTALL_CACHE_DIR` to a directory on the project drive and run `bun install --frozen-lockfile --backend copyfile`.

## Install the server

The server needs Linux x64, systemd, Node.js 22.13 or later and npm. On the build computer, package the service files:

```sh
tar -czf openbot-private-server.tgz -C .openbot-build/private-server account.mjs signal.mjs migrations.json package.json package-lock.json run.mjs install.sh LICENSE NOTICE
```

Transfer the archive to your server through SSH. Extract it under a new directory in `/opt/openbot-private/releases/`. Check its SHA-256 against the copy on the build computer before extraction. In the release directory, install its pinned runtime packages and start the service:

```sh
npm ci --omit=dev --no-audit --no-fund
sudo sh install.sh YOUR_SSH_USER
```

The installer creates the `openbot-private` system user and enables `openbot-private.service`. Its private network namespace has only a loopback interface. Only the owner and the service group can access the directory containing the two Unix sockets. If the installer added your SSH user to this group, open a new SSH connection. The desktop forwards connections to these sockets.

Check the running service on the server:

```sh
systemctl show openbot-private -p ActiveState -p User -p PrivateNetwork
sudo curl --unix-socket /run/openbot-private/account.sock http://127.0.0.1:3100/health/live
```

Keep `/var/lib/openbot-private` across upgrades. It holds the data and the signing identity. Back up this directory with the service stopped for a consistent copy.

## Open the Windows desktop

Confirm the server's SSH host key through your normal trusted connection. Save this JSON in `%LOCALAPPDATA%\OpenBot Private\connection.json`. Replace the SSH destination and identity path with your own. Omit `identityFile` to use your SSH configuration.

```json
{
  "server": "operator@your-server",
  "sshPort": 22,
  "identityFile": "C:/Users/you/.ssh/openbot-key",
  "magpieBaseUrl": "http://127.0.0.1:3425/v1",
  "magpieModel": "auto/deepseek-v4.1-flash"
}
```

Start Magpie, then run `bun run private:desktop`. To select another connection file, run `node scripts/private-desktop.mjs PATH_TO_JSON`. The launcher verifies SSH host trust, opens loopback ports 3100 and 8081, waits for the private account service, and starts Electron. It closes the tunnel when Electron exits. The built desktop requires the project directory and its installed dependencies.

Both a source build and an installed private desktop require the account, Signal, and Magpie addresses at startup. The private launcher supplies these addresses.

Open the launcher again to bring the same window forward, including when the desktop is in the system tray. If a tunnel port is occupied without a matching desktop, the launcher stops.

At sign-in, enter an email-shaped identifier such as `owner@example.test`. The private account service returns the one-time code to the desktop over the SSH tunnel. The desktop shows the code on the verification screen. Access to this tunnel grants access to the account service. Use it only from a trusted, single-user computer.

The desktop stores each server's profile under `%APPDATA%\OpenBot Private\profiles`. The agent workspaces are in the profile's `Workspaces` directory. If you change the SSH destination string, the desktop opens a separate profile.

## Data flow

- The desktop sends chat text and the required conversation history to the selected Magpie endpoint. Magpie controls any further routing to model providers.
- The private client restricts outgoing network requests and child processes. Magpie chat uses its in-process text adapter. Tool execution, arbitrary provider CLIs, and integrations that require external services are unavailable in this mode.
- The account and Signal services run on the private server. Their deployment has no public listening ports. SSH carries the account and Signal connections. This deployment has no TURN relay for other remote peers.
- The private desktop disables mobile push previews, the plugin catalog refresh, upstream analytics, error uploads, and updates.
- Use the private launcher for this fork. The separately installed upstream desktop uses its own profile and network configuration.

## Verify the fork

Run `bun run test:private-network` to check requests and WebSockets in the pinned Electron browser and Node. Run `bun run test:private-magpie` to test chat history, cancellation, and redirects with a local fixture. To test the live loopback Magpie, use `bun run test:private-magpie --live`. It sends one synthetic text request.

After building the server, run `npm ci --prefix .openbot-build/private-server --omit=dev --no-audit --no-fund`, then `bun run test:private-server` to test sign-in, signed Signal connections, and persistence across a restart.
