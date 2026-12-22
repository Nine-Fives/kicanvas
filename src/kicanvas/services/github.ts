/*
    Copyright (c) 2023 Alethea Katherine Flowers.
    Published under the standard MIT License.
    Full text available at: https://opensource.org/licenses/MIT
*/

import { basename } from "../../base/paths";
import { is_array } from "../../base/types";
import { request_error_handler } from "./api-error";
import { github_auth, type GitHubAuth } from "./github-auth";

export class GitHubURLInfo {
    owner: string;
    repo: string;
    type: string;
    ref?: string;
    path?: string;
}

export class GithubContentResponse {
    download_url: string;
    git_url: string;
    html_url: string;
    name: string;
    path: string;
    sha: string;
    size: number;
    type: string;
    url: string;
}

export interface GitHubTreeEntry {
    /** relative to the listed tree */
    path: string;
    type: "blob" | "tree" | "commit";
}

export interface GitHubTreeResponse {
    tree: GitHubTreeEntry[];
    /** true if there were too many entries to return all of them */
    truncated: boolean;
}

export class GitHub {
    static readonly host_name = "github.com";
    static readonly html_base_url = "https://github.com";
    static readonly base_url = "https://api.github.com/";
    static readonly api_version = "2022-11-28";
    static readonly accept_header = "application/vnd.github+json";
    static readonly raw_header = "application/vnd.github.raw+json";

    headers: Record<string, string>;
    last_response?: Response;
    rate_limit_remaining?: number;

    constructor(private auth: GitHubAuth = github_auth) {
        this.headers = {
            Accept: GitHub.accept_header,
            "X-GitHub-Api-Version": GitHub.api_version,
        };
    }

    /**
     * Parse an html (user-facing) URL
     */
    static parse_url(url: string | URL): GitHubURLInfo | null {
        url = new URL(url, GitHub.html_base_url);
        if (url.hostname != GitHub.host_name) {
            return null;
        }

        const path_parts = url.pathname.split("/").map((s) => decodeURI(s));

        if (path_parts.length < 3) {
            return null;
        }

        const [, owner, repo, ...parts] = path_parts;
        if (!owner || !repo) {
            return null;
        }

        let type;
        let ref;
        let path;

        if (parts.length) {
            if (parts[0] == "blob" || parts[0] == "tree") {
                type = parts.shift();
                ref = parts.shift();
                path = parts.join("/");
            }
        } else {
            type = "root";
        }

        if (!type) {
            return null;
        }

        return {
            owner: owner,
            repo: repo,
            type: type,
            ref: ref,
            path: path,
        };
    }

    /**
     * Fetch from the API, adding the signed-in user's token if there is one.
     * If GitHub rejects the token, refresh it once and retry.
     */
    private async fetch(
        url: URL,
        init: { method?: string; body?: string; accept?: string } = {},
    ): Promise<Response> {
        const send = (token: string | null) => {
            const headers: Record<string, string> = { ...this.headers };
            if (init.accept) {
                headers["Accept"] = init.accept;
            }
            if (token) {
                headers["Authorization"] = `Bearer ${token}`;
            }
            return fetch(
                new Request(url, {
                    method: init.method ?? "GET",
                    headers: headers,
                    body: init.body,
                }),
            );
        };

        let token = await this.auth.get_token();
        let response = await send(token);

        if (response.status === 401 && token) {
            token = await this.auth.handle_unauthorized();
            if (token) {
                response = await send(token);
            }
        }

        await request_error_handler(response);

        this.last_response = response;
        this.rate_limit_remaining = parseInt(
            response.headers.get("x-ratelimit-remaining") ?? "",
            10,
        );

        return response;
    }

    async request(
        path: string,
        params?: Record<string, string>,
        data?: unknown,
    ): Promise<unknown> {
        const static_this = this.constructor as typeof GitHub;

        const url = new URL(path, static_this.base_url);

        if (params) {
            const url_params = new URLSearchParams(params).toString();
            url.search = `?${url_params}`;
        }

        const response = await this.fetch(url, {
            method: data ? "POST" : "GET",
            body: data ? JSON.stringify(data) : undefined,
        });

        if (
            response.headers.get("content-type") ==
            "application/json; charset=utf-8"
        ) {
            return await response.json();
        } else {
            return await response.text();
        }
    }

    async repos_contents(
        owner: string,
        repo: string,
        path: string,
        ref?: string,
    ) {
        // https://docs.github.com/en/rest/repos/contents
        // <api_base>/repos/{owner}/{repo}/contents/{path}
        const result = await this.request(
            `repos/${owner}/${repo}/contents/${path}`,
            {
                ref: ref ?? "",
            },
        );

        return is_array(result)
            ? (result as GithubContentResponse[])
            : [result as GithubContentResponse];
    }

    /**
     * Recursively list everything below `path` with a single request.
     * https://docs.github.com/en/rest/git/trees
     */
    async git_tree(
        owner: string,
        repo: string,
        ref: string,
        path?: string,
    ): Promise<GitHubTreeResponse> {
        const tree = encodeURIComponent(path ? `${ref}:${path}` : ref);
        return (await this.request(`repos/${owner}/${repo}/git/trees/${tree}`, {
            recursive: "1",
        })) as GitHubTreeResponse;
    }

    /**
     * Download a file's raw contents through the API. Unlike
     * raw.githubusercontent.com this works for private repos (it accepts the
     * Authorization header cross-origin), and unlike the default JSON
     * response it handles files up to 100 MB instead of 1 MB.
     *
     * `path` is the file's actual path in the repo (not URL-encoded).
     */
    async get_raw(
        owner: string,
        repo: string,
        path: string,
        ref?: string,
    ): Promise<File> {
        const encoded_path = path
            .split("/")
            .map((part) => encodeURIComponent(part))
            .join("/");
        const url = new URL(
            `repos/${owner}/${repo}/contents/${encoded_path}`,
            GitHub.base_url,
        );
        if (ref) {
            url.searchParams.set("ref", ref);
        }

        const response = await this.fetch(url, { accept: GitHub.raw_header });
        const blob = await response.blob();
        return new File([blob], basename(path) ?? "unknown");
    }

    /** The signed-in user, https://docs.github.com/en/rest/users/users */
    async get_user(): Promise<{ login: string; avatar_url: string }> {
        return (await this.request("user")) as {
            login: string;
            avatar_url: string;
        };
    }
}

export class GitHubUserContent {
    static readonly base_url = "https://raw.githubusercontent.com/";

    constructor() {}

    async get(url_or_path: string | URL): Promise<File> {
        const url = new URL(url_or_path, GitHubUserContent.base_url);
        const request = new Request(url, { method: "GET" });
        const response = await fetch(request);
        const blob = await response.blob();
        const name = basename(url) ?? "unknown";

        return new File([blob], name);
    }

    /**
     * Converts GitHub UI paths to valid paths for raw.githubusercontent.com.
     *
     * https://github.com/wntrblm/Helium/blob/main/hardware/board/board.kicad_sch
     * becomes
     * https://raw.githubusercontent.com/wntrblm/Helium/main/hardware/board/board.kicad_sch
     */
    convert_url(url: string | URL): URL {
        const u = new URL(url, "https://github.com/");

        if (u.host == "raw.githubusercontent.com") {
            return u;
        }

        const parts = u.pathname.split("/");

        if (parts.length < 4) {
            throw new Error(
                `URL ${url} can't be converted to a raw.githubusercontent.com URL`,
            );
        }

        const [_, user, repo, blob, ref, ...path_parts] = parts;

        if (blob != "blob") {
            throw new Error(
                `URL ${url} can't be converted to a raw.githubusercontent.com URL`,
            );
        }

        const path = [user, repo, ref, ...path_parts].join("/");

        return new URL(path, GitHubUserContent.base_url);
    }
}
