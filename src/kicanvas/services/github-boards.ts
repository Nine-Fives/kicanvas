/*
    Copyright (c) 2026 Nine Fives.
    Published under the standard MIT License.
    Full text available at: https://opensource.org/licenses/MIT
*/

import { basename, dirname, extension, normalize_join } from "../../base/paths";
import { GitHub, type GitHubTreeEntry, type GitHubURLInfo } from "./github";

/** A KiCad project found in a GitHub repository. */
export interface BoardProject {
    /** The project file's name, without its extension */
    name: string;
    /** Directory containing the project, relative to the repo's root */
    path: string;
    /** GitHub link to the directory, usable as KiCanvas' ?repo= */
    url: string;
}

/**
 * Find the KiCad projects in a (recursive) git tree listing: every directory
 * that directly contains a .kicad_pro along with a board or schematic.
 */
export function find_projects(
    entries: GitHubTreeEntry[],
    info: GitHubURLInfo,
): BoardProject[] {
    const projects = new Map<string, string>();
    const has_document = new Set<string>();

    for (const entry of entries) {
        if (entry.type !== "blob") {
            continue;
        }
        const dir = dirname(entry.path);
        switch (extension(entry.path)) {
            case "kicad_pro":
                if (!projects.has(dir)) {
                    projects.set(
                        dir,
                        basename(entry.path).slice(0, -".kicad_pro".length),
                    );
                }
                break;
            case "kicad_pcb":
            case "kicad_sch":
                has_document.add(dir);
                break;
        }
    }

    const result: BoardProject[] = [];
    for (const [dir, name] of projects) {
        if (!has_document.has(dir)) {
            continue;
        }
        const path = normalize_join(info.path ?? "", dir);
        const url_path = [info.owner, info.repo, "tree", info.ref ?? "HEAD"]
            .concat(path ? path.split("/") : [])
            .map((part) => encodeURIComponent(part))
            .join("/");
        result.push({
            name,
            path,
            url: `${GitHub.html_base_url}/${url_path}`,
        });
    }

    return result.sort((a, b) =>
        a.name.localeCompare(b.name, undefined, {
            numeric: true,
            sensitivity: "base",
        }),
    );
}

/**
 * List the KiCad projects below a GitHub link, e.g.
 * https://github.com/owner/repo/tree/HEAD/boards
 */
export async function list_projects(
    url: string,
    gh: GitHub = new GitHub(),
): Promise<BoardProject[]> {
    const info = GitHub.parse_url(url);
    if (!info) {
        throw new Error(`Not a GitHub repository link: ${url}`);
    }

    const tree = await gh.git_tree(
        info.owner,
        info.repo,
        info.ref ?? "HEAD",
        info.path,
    );
    if (tree.truncated) {
        console.warn(`GitHub's listing of ${url} is incomplete`);
    }
    return find_projects(tree.tree, info);
}
