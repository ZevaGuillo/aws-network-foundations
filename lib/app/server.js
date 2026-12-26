#!/usr/bin/env node
/**
 * Module 1's application.
 *
 * It exists to be reached, not to be useful. Every route here answers a question the
 * infrastructure asks, and nothing else.
 *
 * Run it locally before deploying anything:
 *
 *     PORT=9001 TIER=backend node lib/app/server.js
 *     PORT=9000 TIER=frontend BACKEND_URL=http://localhost:9001 node lib/app/server.js
 *
 * That is the whole reason this is a real file rather than a string inside the CDK app: a syntax
 * error found in a terminal costs a second, and the same error found through an instance that
 * boots cleanly in a private subnet and serves nothing costs an afternoon.
 *
 * Standard library only. See docs/adr/0026-the-application-contract.md.
 *
 * Reconstructed on 2026-12-25. The file the module 1 and module 2 measurements ran against was
 * never committed — the template `.gitignore` rule `*.js` matched it — and did not survive a
 * change of machine. This version is a translation of the contract its Python predecessor
 * implemented (deleted in f0ba385, ADR-0031): the same routes, the same response shapes, the same
 * failure modes. It has not been deployed.
 */

'use strict';

const http = require('http');
const os = require('os');

// Every interface, never the loopback address.
//
// The health check does not originate on this instance. It arrives from the load balancer's
// network interface, across the subnet. Bound to loopback, this process answers a local curl
// perfectly while every probe fails and every target is marked unhealthy - and no log anywhere
// names a bind address. See docs/adr/0026-the-application-contract.md.
const BIND_ADDRESS = '0.0.0.0';

const DEEP_PROBE_TIMEOUT_MS = 2000;

/** Fail loudly rather than guessing, in the manner of lib/environment.ts's guard. */
function required(name) {
  const value = process.env[name];
  if (!value) {
    console.error(
      `${name} is not set. The systemd unit written by user data supplies it; ` +
        'see docs/adr/0027-user-data-terminates-systemd-owns-the-process.md.',
    );
    process.exit(1);
  }
  return value;
}

// Deliberately no default. The port lives in PORTS in the CDK and travels here through the
// systemd unit, so there is exactly one place it can be wrong.
const PORT = Number(required('PORT'));
const TIER = required('TIER');

// Frontend only. Its absence is what makes this process a backend.
const BACKEND_URL = process.env.BACKEND_URL;

const HOSTNAME = os.hostname();

/**
 * Cross the chain layers 2 and 3 built, and report how long it took.
 *
 * This is not a health check and no target group may ever point at it. The backend's health is
 * already measured, per target, by its own target group behind the internal balancer. What this
 * adds is the part that measurement cannot cover: this tier's egress, the layer 2 rule permitting
 * it into the internal balancer, that balancer's listener, and DNS resolution inside the VPC.
 *
 * It resolves with a duration rather than a boolean because the interesting answer is a number.
 * It never rejects: a failure to reach the backend is the measurement, not an error.
 *
 * See docs/adr/0029-the-deep-check-is-a-reachability-probe.md.
 */
/**
 * The reason a probe failed, in words a reader can act on.
 *
 * `String(error)` is not enough: when a name resolves to more than one address, Node tries them
 * all and reports an `AggregateError` whose own message is empty, so the probe would answer
 * "AggregateError" instead of "ECONNREFUSED". The first underlying attempt carries the cause.
 */
function describeFailure(error) {
  const cause = Array.isArray(error.errors) && error.errors.length > 0 ? error.errors[0] : error;
  return cause.code ? `${cause.code}: ${cause.message}` : String(cause.message || cause);
}

function probeBackend() {
  const started = performance.now();
  const through = BACKEND_URL;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (reached, backend) => {
      if (settled) return;
      settled = true;
      resolve({
        reached,
        through,
        elapsed_ms: Math.round((performance.now() - started) * 10) / 10,
        backend,
      });
    };

    const request = http.get(`${BACKEND_URL}/health`, { timeout: DEEP_PROBE_TIMEOUT_MS }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body += chunk;
      });
      response.on('end', () => {
        try {
          finish(true, JSON.parse(body));
        } catch (error) {
          finish(false, describeFailure(error));
        }
      });
      response.on('error', (error) => finish(false, describeFailure(error)));
    });

    request.on('timeout', () => request.destroy(new Error('timed out')));
    request.on('error', (error) => finish(false, describeFailure(error)));
  });
}

function respond(response, status, payload) {
  const body = `${JSON.stringify(payload, null, 2)}\n`;
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  response.end(body);
}

async function handle(request, response) {
  if (request.method !== 'GET') {
    respond(response, 405, { status: 'method not allowed', method: request.method });
    return;
  }

  if (request.url === '/health') {
    // Shallow, and that is the decision rather than the easy option. Nothing downstream is
    // touched. See docs/adr/0019-shallow-health-check-at-the-balancer.md.
    respond(response, 200, { status: 'ok', tier: TIER, host: HOSTNAME });
  } else if (request.url === '/health/deep') {
    if (BACKEND_URL === undefined) {
      respond(response, 501, {
        status: 'not applicable',
        tier: TIER,
        reason: 'this tier has no downstream dependency to reach',
      });
    } else {
      respond(response, 200, { status: 'probed', tier: TIER, probe: await probeBackend() });
    }
  } else if (request.url === '/') {
    respond(response, 200, {
      tier: TIER,
      host: HOSTNAME,
      runtime: 'node',
      routes: ['/health', '/health/deep'],
    });
  } else {
    respond(response, 404, { status: 'no such route', path: request.url });
  }
}

const server = http.createServer((request, response) => {
  // One line per request on stdout, which systemd captures into the journal with its own
  // timestamp, so this line carries none.
  response.on('finish', () => {
    console.log(`${request.socket.remoteAddress} "${request.method} ${request.url}" ${response.statusCode}`);
  });
  handle(request, response).catch((error) => {
    console.error(error);
    if (!response.headersSent) respond(response, 500, { status: 'error' });
  });
});

server.listen(PORT, BIND_ADDRESS, () => {
  console.log(`${TIER} listening on ${BIND_ADDRESS}:${PORT}`);
});
