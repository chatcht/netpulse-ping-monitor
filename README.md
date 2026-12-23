# Netpulse · Local ping and packet loss monitor

Did the connection drop during a call, or did latency just spike? Netpulse pings one host every three seconds and plots the results in a local browser dashboard. Inspect jitter, packet loss, uptime and recent outages from the last 15 minutes to the last 30 days.

![Netpulse showing a latency spike in a 15-minute sample](docs/preview.png)

*Demo with synthetic latency data. Your history starts empty.*

## Run on Linux

Use Node.js 24 or newer with built-in SQLite and Linux iputils at `/usr/bin/ping`. No npm packages or database service are required.

```sh
git clone https://github.com/chatcht/netpulse-ping-monitor.git
cd netpulse-ping-monitor
node server.mjs
```

Open [127.0.0.1:4733](http://127.0.0.1:4733). To change the port, start with `PORT=8080 node server.mjs`. Stop with Ctrl+C.

## Check a connection

1. The first probe goes to Cloudflare's `1.1.1.1`. Enter an IPv4 address or a fully qualified domain name and press Enter to change the target.
2. Try your router's LAN address during a slowdown. Then switch back to an external target. Loss to the router is a reason to check Wi-Fi or the local network first.
3. Select a longer time range to compare recurring spikes. Each target has its own history.

Some hosts ignore or limit ICMP. A missed reply alone cannot tell you whether a web service is down. If every probe fails, try `/usr/bin/ping -n -c 1 1.1.1.1` from the same account.

## Local data

The server listens on loopback. It records targets, samples and outages in `data/netpulse.sqlite` and prunes old samples after 90 days. Monitoring runs only while the process is running. Keep the database private if it contains internal hostnames.

[MIT license](LICENSE)
