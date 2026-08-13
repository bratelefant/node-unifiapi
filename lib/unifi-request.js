let http = require('http');
let https = require('https');
let zlib = require('zlib');
let merge = require('merge');
let debug = require('debug')('UnifiRequest');

let defaultOptions = {
    'username': 'unifi',
    'password': 'unifi',
    'loggedIn': false,
    'baseUrl': 'https://127.0.0.1:8443',
    'debug': false,
    'debugNet': false,
    'headers': {
        'Content-type': 'application/json',
        'Referer': '/login'
    },
    'gzip': true
};

function UnifiRequest(options) {
    if (!(this instanceof UnifiRequest)) return new UnifiRequest(options);
    merge(this, defaultOptions, options);
    if (this.debug) debug.enabled = true;
    this.cookies = new Map();
    this.__q = {
        login: []
    };
    debug('UnifiAPI-request Initialized with options %o', options);
}

/**
 * Enable or disable debugging
 * @param {boolean} enabled Enable or Disable debugging
 * @return {undefined}
 */
UnifiRequest.prototype.debugging = function(enabled) {
    this.debug = enabled;
    debug.enabled = this.debug ? true : false;
    debug('Debug is', this.debug ? 'enabled' : 'disabled');
};

UnifiRequest.prototype._storeCookies = function(setCookieHeaders) {
    (setCookieHeaders || []).forEach(header => {
        let pair = header.split(';', 1)[0];
        let separator = pair.indexOf('=');
        if (separator < 1) return;
        let name = pair.slice(0, separator).trim();
        let value = pair.slice(separator + 1).trim();
        if (/max-age=0/i.test(header) || /expires=Thu, 01 Jan 1970/i.test(header)) {
            this.cookies.delete(name);
        } else {
            this.cookies.set(name, value);
        }
    });
};

UnifiRequest.prototype._cookieHeader = function() {
    return Array.from(this.cookies.entries()).map(([name, value]) => `${name}=${value}`).join('; ');
};

UnifiRequest.prototype._decodeBody = function(buffer, encoding) {
    return new Promise((resolve, reject) => {
        if (encoding === 'gzip') return zlib.gunzip(buffer, done);
        if (encoding === 'deflate') return zlib.inflate(buffer, done);
        if (encoding === 'br') return zlib.brotliDecompress(buffer, done);
        resolve(buffer);

        function done(error, result) {
            if (error) reject(error);
            else resolve(result);
        }
    });
};

UnifiRequest.prototype._parseBody = function(buffer, contentType) {
    let body = buffer.toString('utf8');
    if (!body) return body;
    if (/application\/json/i.test(contentType || '') || /^[\s]*[\[{]/.test(body)) {
        try {
            return JSON.parse(body);
        } catch (error) {
            debug('Unable to parse response as JSON: %s', error.message);
        }
    }
    return body;
};

UnifiRequest.prototype._request = function(url = '', jsonParams = undefined, headers = {}, method = undefined, baseUrl = undefined) {
    if (typeof method === 'undefined') {
        if (typeof jsonParams === 'undefined') method = 'GET';
        else method = 'POST';
    }

    let target = new URL(url, baseUrl || this.baseUrl);
    let body = typeof jsonParams === 'undefined' ? undefined : JSON.stringify(jsonParams);
    let requestHeaders = merge(true, {}, this.headers, headers);
    let cookie = this._cookieHeader();
    if (cookie) requestHeaders.Cookie = cookie;
    if (this.gzip) requestHeaders['Accept-Encoding'] = 'gzip, deflate, br';
    if (typeof body !== 'undefined') requestHeaders['Content-Length'] = Buffer.byteLength(body);

    let options = {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: method,
        headers: requestHeaders,
        rejectUnauthorized: false
    };
    let transport = target.protocol === 'http:' ? http : https;

    return new Promise((resolve, reject) => {
        if (this.debugNet) debug('%s %s', method, target.href);
        let req = transport.request(options, resp => {
            let chunks = [];
            resp.on('data', chunk => chunks.push(chunk));
            resp.on('error', reject);
            resp.on('end', () => {
                this._storeCookies(resp.headers['set-cookie']);
                this._decodeBody(Buffer.concat(chunks), resp.headers['content-encoding'])
                    .then(decoded => {
                        let responseBody = this._parseBody(decoded, resp.headers['content-type']);
                        if (this.debugNet) debug('%s %s -> %s', method, target.href, resp.statusCode);
                        if (resp.statusCode < 200 || resp.statusCode > 299) {
                            let error = responseBody instanceof Error ? responseBody : new Error(
                                typeof responseBody === 'string' ? responseBody : JSON.stringify(responseBody)
                            );
                            error.body = responseBody;
                            error.response = resp;
                            return reject(error);
                        }
                        resolve(responseBody);
                    })
                    .catch(reject);
            });
        });
        req.on('error', reject);
        if (typeof body !== 'undefined') req.write(body);
        req.end();
    });
};

UnifiRequest.prototype.login = function(username, password) {
    return new Promise((resolve, reject) => {
        if (this.loggedIn) {
            return resolve({
                meta: { rc: 'ok' }
            });
        }
        this.__q.login.push({ resolve: resolve, reject: reject });
        debug('Trying to log in with username: %s', username || this.username);
        if (this.__q.login.length > 1) {
            debug('Waiting login to be completed...');
            return;
        }
        this._request('/api/login', {
            username: username || this.username,
            password: password || this.password
        }).then((data) => {
            if (typeof data === 'object' && data.meta && data.meta.rc === 'ok') {
                debug('Successfuly logged in', data.meta);
                this.loggedIn = true;
                this.__q.login.forEach(n => n.resolve(data));
                this.__q.login = [];
            } else {
                debug('Error with the authentication', data);
                this.__q.login.forEach(n => n.reject(data || 'Authentication error'));
                this.__q.login = [];
                this.loggedIn = false;
            }
        }).catch(e => {
            this.__q.login.forEach(n => n.reject(new Error('Authentication error: ' + e.message)));
            this.__q.login = [];
            this.loggedIn = false;
        });
    });
};

UnifiRequest.prototype.logout = function() {
    return new Promise((resolve, reject) => {
        this._request('/logout')
            .then((data) => {
                this.loggedIn = false;
                this.cookies.clear();
                resolve(data);
            })
            .catch(reject);
    });
};

UnifiRequest.prototype.req = function(url = '/', jsonParams = undefined, headers = {}, method = undefined, baseUrl = undefined) {
    if (typeof method === 'undefined') {
        if (typeof jsonParams === 'undefined') method = 'GET';
        else method = 'POST';
    }
    return new Promise((resolve, reject) => {
        let procFunc = data => {
            if (typeof data === 'string' && data.charAt(0) === '{') data = JSON.parse(data);
            if (typeof data === 'object' &&
                typeof data.meta === 'object' &&
                data.meta.rc === 'ok') return resolve(data);
            reject(data);
        };
        this.login()
            .then(() => {
                this._request(url, jsonParams, headers, method, baseUrl)
                    .then(procFunc)
                    .catch(error => {
                        let responseBody = error && error.body;
                        let loginRequired = typeof responseBody === 'string' && responseBody.match('api.err.LoginRequired');
                        if ((error.response && error.response.statusCode == 401) || loginRequired) {
                            debug('We have to reauthenticate again', error);
                            this.loggedIn = false;
                            this.login()
                                .then(() => this._request(url, jsonParams, headers, method, baseUrl))
                                .then(procFunc)
                                .catch(reject);
                        } else reject(error);
                    });
            })
            .catch(reject);
    });
};

module.exports = UnifiRequest;
