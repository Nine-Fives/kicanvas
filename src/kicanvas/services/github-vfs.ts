/*
    Copyright (c) 2023 Alethea Katherine Flowers.
    Published under the standard MIT License.
    Full text available at: https://opensource.org/licenses/MIT
*/

import {
    basename,
    dirname,
    extension,
    normalize_join,
    based_on,
} from "../../base/paths";
import { GitHub, GitHubUserContent, type GitHubURLInfo } from "./github";
import { github_auth } from "./github-auth";
import { FileSystemBase, type FileEntry } from "./vfs";

const gh_user_content = new GitHubUserContent();
const gh = new GitHub();

interface GitHubFileSource {
    /** raw.githubusercontent.com URL, used when not signed in */
    download_url: URL;
    /** path within the repo, used with the API when signed in */
    repo_path: string;
}

/**
 * Virtual file system for GitHub.
 */
export class GitHubFileSystem extends FileSystemBase {
    private sources: Map<string, GitHubFileSource>;

    constructor(
        url: string | URL,
        private gh_repo: GitHubURLInfo,
        private single_file = false,
    ) {
        super();
        this.sources = new Map<string, GitHubFileSource>();

        // try using `raw.github` directly for single file
        if (single_file) {
            // Handles URLs like this:
            // https://github.com/wntrblm/Helium/blob/main/hardware/board/board.kicad_sch
            // In single-file mode, just store file basename
            const guc_url = gh_user_content.convert_url(url);
            const name = basename(guc_url);
            this.sources.set(name, {
                download_url: guc_url,
                repo_path: gh_repo.path ?? name,
            });
        }
    }

    async load_file(path: string): Promise<File> {
        const source = this.sources.get(path);
        if (!source) {
            throw new Error(`File ${path} not found!`);
        }

        // raw.githubusercontent.com can't serve private repos to a browser,
        // so when signed in go through the API instead.
        if (github_auth.signed_in) {
            return await gh.get_raw(
                this.gh_repo.owner,
                this.gh_repo.repo,
                source.repo_path,
                this.gh_repo.ref,
            );
        }

        return await gh_user_content.get(source.download_url);
    }

    async enumerate(cur_dir: string): Promise<FileEntry[]> {
        if (this.single_file) {
            // single file, return all files directly
            return Array.from(this.sources.keys()).map((v) => ({
                type: "file",
                path: v,
            }));
        }

        const base_dir = this.gh_repo.path ?? "";
        const full_path = normalize_join(base_dir, cur_dir);

        const contents = await gh.repos_contents(
            this.gh_repo.owner,
            this.gh_repo.repo,
            full_path,
            this.gh_repo.ref,
        );

        const result: FileEntry[] = [];
        for (const it of contents) {
            if (it.type === "file" && GitHubFileSystem.is_kicad_file(it.name)) {
                const path = decodeURI(it.path);
                const file_path = based_on(base_dir, path);

                this.sources.set(file_path, {
                    download_url: new URL(it.download_url),
                    repo_path: it.path,
                });

                result.push({
                    type: "file",
                    path: file_path,
                });
            } else if (it.type === "dir") {
                const path = decodeURI(it.path);
                const dir_path = based_on(base_dir, path);

                result.push({
                    type: "directory",
                    path: dir_path,
                });
            }
        }

        return result;
    }

    public static async fromURLs(
        url: string | URL,
    ): Promise<GitHubFileSystem | null> {
        const info = GitHub.parse_url(url);

        if (!info) {
            return null;
        }

        // Link to the root of a repo, treat it as tree using HEAD
        if (info.type == "root") {
            info.ref = "HEAD";
            info.type = "tree";
        }

        // If it's one file just load one file.
        let single_file = false;
        if (info.type === "blob") {
            const ext_name = extension(info.path!);
            if (["kicad_sch", "kicad_pcb"].includes(ext_name)) {
                single_file = true;
            } else {
                // Link to non-kicad file, try using the containing directory.
                info.type = "tree";
                if (ext_name.length !== 0) {
                    info.path = dirname(info.path!);
                }
            }
        }

        return new GitHubFileSystem(url, info, single_file);
    }
}
