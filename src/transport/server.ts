import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';
import { absent, minute, Problem, type Minute } from '../core.js';
import { canonical, digest, Store } from '../store.js';
import * as input from './input.js';
import { mutations } from './mutations.js';
import { queries } from './queries.js';
import { supplierMutations, supplierQueries } from './supplier-operations.js';

const readRoutes = [...queries, ...supplierQueries];
const writeRoutes = [...mutations, ...supplierMutations];

const maxBytes = 40 * 1024;

async function jsonBody(request: IncomingMessage) {
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
        request.resume();
        throw new Problem(415, 'json_required', '需要 JSON 请求');
    }
    if (Number(request.headers['content-length']) > maxBytes) {
        request.resume();
        throw new Problem(413, 'body_size', '请求超出大小限制');
    }
    let length = 0;
    const pieces: Buffer[] = [];
    for await (const chunk of request) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        length += buffer.length;
        if (length <= maxBytes) {
            pieces.push(buffer);
        }
    }
    if (length > maxBytes) {
        throw new Problem(413, 'body_size', '请求超出大小限制');
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(pieces)));
    } catch {
        throw new Problem(400, 'invalid_json', '请求体不是可读取的 JSON');
    }
    return input.body(parsed);
}

function ids(match: RegExpMatchArray): string[] {
    try {
        return match.slice(1).map(value => input.identifier(decodeURIComponent(value), '路径编号'));
    } catch (error) {
        if (error instanceof URIError) {
            throw new Problem(400, 'path_encoding', '请求路径编码无效');
        }
        throw error;
    }
}

function send(response: ServerResponse, status: number, value: unknown) {
    const content = JSON.stringify(value);
    response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(content),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
    });
    response.end(content);
}

export function createDesk(options: {
    file: string;
    clock?: () => Minute;
    onError?: (error: unknown) => void;
}) {
    const store = new Store(options.file);
    const now = options.clock ?? (() => minute(new Date()));
    return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (request, response) => {
        try {
            const url = new URL(request.url ?? '/', 'http://localhost');
            if (request.method === 'GET' && ['/', '/health', '/healthz'].includes(url.pathname)) {
                send(response, 200, { ok: true, service: 'compute-rental-desk', revision: store.inspect((_state, rev) => rev) });
                return;
            }
            if (request.method !== 'GET' && request.method !== 'POST') {
                throw new Problem(405, 'method', '只支持 GET 与 POST');
            }
            if (request.headers.origin) {
                throw new Problem(403, 'cross_origin', '业务请求须从可信办事端提交');
            }
            const actor = input.actor(request.headers);
            if (request.method === 'GET') {
                for (const route of readRoutes) {
                    const match = url.pathname.match(route.path);
                    if (match) {
                        const parameters = ids(match);
                        const readAt = now();
                        send(response, 200, store.inspect((state, revision) => ({
                            result: route.execute({ state, store, actor, ids: parameters, now: readAt, params: url.searchParams }),
                            revision,
                        })));
                        return;
                    }
                }
            } else {
                for (const route of writeRoutes) {
                    const match = url.pathname.match(route.path);
                    if (match) {
                        const parameters = ids(match);
                        const key = input.identifier(request.headers['idempotency-key'], '请求编号');
                        const data = await jsonBody(request);
                        const writeAt = now();
                        const fingerprint = digest(canonical({ action: route.action, parameters, data }));
                        send(response, 200, store.update({
                            actor, at: writeAt, action: route.action, key, fingerprint,
                            subject: parameters[0] ?? input.optionalId(data.id ?? data.tenant, '业务编号') ?? 'desk',
                        }, state => route.execute({ state, actor, data, ids: parameters, now: writeAt })));
                        return;
                    }
                }
            }
            absent('route_missing', '找不到该业务操作');
        } catch (error) {
            if (!response.destroyed && !response.headersSent) {
                if (error instanceof Problem) {
                    send(response, error.status, { code: error.code, message: error.message });
                } else {
                    options.onError?.(error);
                    send(response, 500, { code: 'internal', message: '未能确认办理结果，请用原请求编号重试' });
                }
            }
        }
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const port = input.count(Number(process.env.PORT ?? 3000), '端口', 1, 65535);
    const server = createDesk({ file: process.env.DESK_FILE ?? 'var/desk.json', onError: error => console.error(error) });
    server.listen(port, '127.0.0.1', () => console.log(`算力租用后台在本机 ${port} 端口接收请求`));
}
