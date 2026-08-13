const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const test = require('node:test');
const UnifiAPI = require('../index');

const ok = data => ({ meta: { rc: 'ok' }, data });

test('keeps the Plan B API contract without request or uuid', async t => {
    let loginCount = 0;
    let requests = [];
    let server = http.createServer((req, res) => {
        let chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            let rawBody = Buffer.concat(chunks).toString('utf8');
            let body = rawBody ? JSON.parse(rawBody) : undefined;
            requests.push({ method: req.method, url: req.url, body, cookie: req.headers.cookie });

            if (req.url === '/api/login') {
                loginCount += 1;
                res.setHeader('Set-Cookie', `unifises=session-${loginCount}; Path=/; HttpOnly`);
                return json(res, ok([]));
            }
            if (!req.headers.cookie) {
                res.statusCode = 401;
                return json(res, { meta: { rc: 'error', msg: 'api.err.LoginRequired' } });
            }
            if (req.url === '/api/self/sites') return json(res, ok([{ name: 'default' }]));
            if (req.url === '/api/stat/sites') return gzipJson(res, ok([{ name: 'default', health: [] }]));
            if (req.url === '/api/s/default/cmd/hotspot') return json(res, ok([{ create_time: 123 }]));
            if (req.url === '/api/s/default/stat/voucher') return json(res, ok([{ note: 'teacher', code: '123' }]));
            if (req.url === '/api/s/default/list/wlanconf') return json(res, ok([{ name: 'School', x_passphrase: 'secret' }]));
            res.statusCode = 404;
            json(res, { meta: { rc: 'error' } });
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));

    let port = server.address().port;
    let api = UnifiAPI({
        baseUrl: `http://127.0.0.1:${port}`,
        username: 'planb',
        password: 'password',
        site: 'default'
    });

    assert.deepEqual(await api.list_sites(), ok([{ name: 'default' }]));
    assert.deepEqual(await api.stat_sites(), ok([{ name: 'default', health: [] }]));
    assert.deepEqual(await api.create_voucher(1, 90, 1, 'teacher'), ok([{ create_time: 123 }]));
    assert.deepEqual(await api.stat_voucher(), ok([{ note: 'teacher', code: '123' }]));
    assert.deepEqual(await api.list_wlanconf(), ok([{ name: 'School', x_passphrase: 'secret' }]));

    assert.equal(loginCount, 1);
    assert.equal(requests[0].body.username, 'planb');
    assert.equal(requests[1].cookie, 'unifises=session-1');
    assert.deepEqual(requests.find(entry => entry.url.endsWith('/cmd/hotspot')).body, {
        note: 'teacher',
        cmd: 'create-voucher',
        expire: 90,
        n: 1,
        quota: 1
    });
});

test('logs in again once after an expired session', async t => {
    let loginCount = 0;
    let protectedCount = 0;
    let server = http.createServer((req, res) => {
        if (req.url === '/api/login') {
            loginCount += 1;
            res.setHeader('Set-Cookie', `unifises=session-${loginCount}; Path=/; HttpOnly`);
            return json(res, ok([]));
        }
        protectedCount += 1;
        if (protectedCount === 1) {
            res.statusCode = 401;
            return json(res, { meta: { rc: 'error', msg: 'api.err.LoginRequired' } });
        }
        json(res, ok([{ name: 'default' }]));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));

    let api = UnifiAPI({ baseUrl: `http://127.0.0.1:${server.address().port}` });
    assert.deepEqual(await api.list_sites(), ok([{ name: 'default' }]));
    assert.equal(loginCount, 2);
    assert.equal(protectedCount, 2);
});

function json(res, value) {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(value));
}

function gzipJson(res, value) {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Encoding', 'gzip');
    res.end(zlib.gzipSync(JSON.stringify(value)));
}
