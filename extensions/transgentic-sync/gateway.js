// This setting belongs to the current browser profile. Only the port is configurable.
const syncGateway = {
  defaultPort: 58420,
  valid(port) {
    return Number.isInteger(port) && port >= 1024 && port <= 65535;
  },
  async read(storage) {
    const { gatewayPort } = await storage.get('gatewayPort');
    return this.valid(gatewayPort) ? gatewayPort : this.defaultPort;
  },
  origin(port) {
    if (!this.valid(port)) throw new Error('Gateway port must be between 1024 and 65535.');
    return 'http://127.0.0.1:' + port;
  },
};
