# Run your own hoff relay

hoff sends everything through a relay server. By default that's the public [ntfy.sh](https://ntfy.sh),
which caps files at **2 MB**. Running your own lifts that to whatever you set (2 GB in this config),
keeps your traffic off a shared server, and costs about as much as the smallest VPS.

The relay is plain [ntfy](https://docs.ntfy.sh). hoff encrypts every message and file on the device
before it leaves, with a key only your paired devices have, so the server only ever stores ciphertext
it can't read. It still sees when things are sent, how big they are, and from which IP.

## 1. Start it

On any Linux box with Docker:

```sh
git clone <this repo> && cd hoff/server
# edit server.yml: set base-url to the address you'll reach it at
docker compose up -d
```

`server.yml` makes the server private (`auth-default-access: deny-all`), so nobody can use it without
a token.

## 2. Put HTTPS in front

The compose file only listens on `127.0.0.1:2586`. Pick one:

- **Caddy** (public domain, automatic certificates). `Caddyfile`:

  ```
  hoff.example.com {
      reverse_proxy 127.0.0.1:2586
  }
  ```

- **Tailscale** (no public exposure at all): change the port mapping to your tailnet IP and use
  `http://<machine>.<tailnet>.ts.net:2586` as the address. Both devices need to be on the tailnet.

Plain `http://` on a home network also works. It's still end-to-end encrypted, but the access token
travels in the clear.

## 3. Make an access token

```sh
docker compose exec ntfy ntfy user add --role=admin hoff     # asks for a password
docker compose exec ntfy ntfy token add hoff                 # prints tk_...
```

## 4. Point hoff at it

On the PC: **Actions → Relay server → Use my own**. Enter the address and the token, then
**Connect**. hoff checks that the server answers before switching.

Then **re-scan the pairing code with your phone**. The phone learns the address and token from the
code. Your pairing key stays the same, so your history is kept.

To go back to ntfy.sh, open the same card and choose **Use ntfy.sh**.

## Limits

| Setting in `server.yml`               | Default here | What it does                               |
| ------------------------------------- | ------------ | ------------------------------------------ |
| `attachment-file-size-limit`          | 2G           | Largest single file                        |
| `attachment-expiry-duration`          | 6h           | How long a file waits to be downloaded     |
| `cache-duration`                      | 12h          | How long an offline device can catch up    |
| `attachment-total-size-limit`         | 20G          | Disk space for files waiting to be fetched |

hoff asks the server for its file limit and tells you up front when something is too big. With
**Wi-Fi direct** on, files over the limit go straight to the other device whenever both are on the
same network.
