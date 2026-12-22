/*
    Copyright (c) 2026 Nine Fives.
    Published under the standard MIT License.
    Full text available at: https://opensource.org/licenses/MIT
*/

import { assert } from "chai";
import {
    GitHub,
    type GitHubTreeEntry,
} from "../../src/kicanvas/services/github";
import {
    find_projects,
    list_projects,
} from "../../src/kicanvas/services/github-boards";
import { make_auth } from "./github-auth-helpers";

const blob = (path: string): GitHubTreeEntry => ({ path, type: "blob" });

suite("kicanvas.services.github-boards", function () {
    const info = { owner: "o", repo: "r", type: "tree", path: "boards" };

    test("finds project directories, sorted by name", function () {
        const projects = find_projects(
            [
                { path: "b10", type: "tree" },
                blob("b10/b10.kicad_pro"),
                blob("b10/b10.kicad_pcb"),
                blob("b10/release/b10.kicad_pcb"),
                blob("B2/B2.kicad_pro"),
                blob("B2/B2.kicad_sch"),
                blob("empty/empty.kicad_pro"),
                blob("docs/README.md"),
            ],
            info,
        );

        assert.deepEqual(projects, [
            {
                name: "B2",
                path: "boards/B2",
                url: "https://github.com/o/r/tree/HEAD/boards/B2",
            },
            {
                name: "b10",
                path: "boards/b10",
                url: "https://github.com/o/r/tree/HEAD/boards/b10",
            },
        ]);
    });

    test("project links parse back to the project's directory", function () {
        const [project] = find_projects(
            [blob("a b/x.kicad_pro"), blob("a b/x.kicad_pcb")],
            { ...info, ref: "abc123" },
        );

        const parsed = GitHub.parse_url(project!.url)!;
        assert.equal(parsed.ref, "abc123");
        assert.equal(parsed.path, "boards/a b");
    });

    test("lists a repo with one tree request", async function () {
        const real_fetch = window.fetch;
        const seen: string[] = [];
        window.fetch = (async (input: Request) => {
            seen.push(input.url);
            return new Response(
                JSON.stringify({
                    truncated: false,
                    tree: [blob("x/x.kicad_pro"), blob("x/x.kicad_pcb")],
                }),
                {
                    headers: {
                        "Content-Type": "application/json; charset=utf-8",
                    },
                },
            );
        }) as typeof fetch;

        try {
            const projects = await list_projects(
                "https://github.com/o/r/tree/HEAD/boards",
                new GitHub(make_auth().auth),
            );
            assert.deepEqual(
                projects.map((p) => p.name),
                ["x"],
            );
        } finally {
            window.fetch = real_fetch;
        }

        assert.deepEqual(seen, [
            "https://api.github.com/repos/o/r/git/trees/HEAD%3Aboards?recursive=1",
        ]);
    });
});
