/*
    Copyright (c) 2025 Xiang Yang.
    Published under the standard MIT License.
    Full text available at: https://opensource.org/licenses/MIT
*/
export class BaseAPIError extends Error {
    constructor(
        public override name: string,
        public url: string,
        public description: string,
        public response?: Response,
    ) {
        super(`API Error: ${name}: ${url}: ${description}`);
    }
}

export class UnknownError extends BaseAPIError {
    constructor(url: string, description: string, response: Response) {
        super(`UnknownError`, url, description, response);
    }
}

export class NotFoundError extends BaseAPIError {
    constructor(url: string, response: Response) {
        super(`NotFoundError`, url, "not found", response);
    }
}

export class ForbiddenError extends BaseAPIError {
    constructor(url: string, response: Response) {
        super(`ForbiddenError`, url, "forbidden", response);
    }
}

export class UnauthorizedError extends BaseAPIError {
    constructor(url: string, response: Response) {
        super(`UnauthorizedError`, url, "unauthorized", response);
    }
}

export async function request_error_handler(response: Response) {
    if (response.ok) {
        return;
    }
    switch (response.status) {
        case 401:
            throw new UnauthorizedError(response.url, response);
        case 403:
            throw new ForbiddenError(response.url, response);
        case 404:
            throw new NotFoundError(response.url, response);
        default:
            throw new UnknownError(
                response.url,
                `HTTP ${response.status}: ${await response.text()}`,
                response,
            );
    }
}
