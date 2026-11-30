# User-level TCP forwarder for services that run inside WSL2 and bind 127.0.0.1.
# Listens on this machine's LAN address and relays to 127.0.0.1 on the same port (the WSL localhost relay).
# No admin rights needed. Windows Firewall still decides who may connect: see expose-firewall.ps1.
#
#   pythonw lan_fwd.py 192.168.1.50 8001 8002        (example address: this machine on the LAN)
#
# Stop it by ending the python process. It does not survive a logoff.
import asyncio
import sys

if len(sys.argv) < 3:
    sys.exit("usage: lan_fwd.py LISTEN_ADDR PORT [PORT ...]")
LISTEN_ADDR = sys.argv[1]
PORTS = tuple(int(p) for p in sys.argv[2:])


async def pipe(reader, writer):
    try:
        while True:
            data = await reader.read(65536)
            if not data:
                break
            writer.write(data)
            await writer.drain()
    except Exception:
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


def handler(port):
    async def handle(client_reader, client_writer):
        try:
            up_reader, up_writer = await asyncio.open_connection("127.0.0.1", port)
        except Exception:
            client_writer.close()
            return
        await asyncio.gather(pipe(client_reader, up_writer), pipe(up_reader, client_writer))
    return handle


async def main():
    servers = []
    for port in PORTS:
        servers.append(await asyncio.start_server(handler(port), LISTEN_ADDR, port))
        print("fwd up", (LISTEN_ADDR, port), "->", ("127.0.0.1", port), flush=True)
    await asyncio.gather(*(s.serve_forever() for s in servers))


asyncio.run(main())
