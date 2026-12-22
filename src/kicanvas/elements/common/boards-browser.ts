/*
    Copyright (c) 2026 Nine Fives.
    Published under the standard MIT License.
    Full text available at: https://opensource.org/licenses/MIT
*/

import { basename } from "../../../base/paths";
import { css, html } from "../../../base/web-components";
import { KCUIElement, type KCUITextFilterInputElement } from "../../../kc-ui";
import { list_projects, type BoardProject } from "../../services/github-boards";

/**
 * <kc-boards-browser> lists the KiCad projects in a GitHub repository, with
 * a link to open each one. It's empty until `load()` is called.
 */
export class KCBoardsBrowserElement extends KCUIElement {
    static override styles = [
        ...KCUIElement.styles,
        css`
            :host {
                display: flex;
                flex-direction: column;
                min-height: 0;
                color: var(--panel-fg);
                background: var(--panel-bg);
                border: 1px solid var(--grid-outline);
            }

            ul {
                margin: 0;
                padding: 0;
                list-style: none;
                overflow-y: auto;
            }

            a {
                display: flex;
                align-items: baseline;
                gap: 1em;
                padding: 0.4em 0.75em;
                color: inherit;
                text-decoration: none;
            }

            a:hover,
            a:focus-visible {
                outline: none;
                background: var(--dropdown-hover-bg);
            }

            .path {
                flex: 1;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
                text-align: right;
                font-size: 0.8em;
                color: #aaa;
            }

            p {
                margin: 0;
                padding: 0.4em 0.75em;
            }
        `,
    ];

    #projects: BoardProject[] = [];
    #message: string | null = null;

    async load(repo_url: string) {
        this.#projects = [];
        this.#message = "Loading boards...";
        this.update();

        try {
            this.#projects = await list_projects(repo_url);
            this.#message = this.#projects.length ? null : "No boards found.";
        } finally {
            this.update();
        }
    }

    override render() {
        if (this.#message) {
            return html`<p>${this.#message}</p>`;
        }

        const rows = this.#projects.map((project) => {
            // A plain link, so that the back button, opening in a new tab
            // and copying the link all work.
            const href = new URL(window.location.href);
            href.search = "";
            href.hash = "";
            href.searchParams.set("repo", project.url);
            return html`<li>
                <a href="${href.toString()}">
                    <span>${project.name}</span>
                    <span class="path">
                        ${basename(project.path) !== project.name
                            ? project.path
                            : ""}
                    </span>
                </a>
            </li>` as HTMLElement;
        });

        const filter = html`<kc-ui-text-filter-input></kc-ui-text-filter-input>`;
        const no_match = html`<p hidden>No matching boards.</p>` as HTMLElement;

        filter.addEventListener("input", () => {
            const words = (filter as KCUITextFilterInputElement).value
                .toLowerCase()
                .split(/\s+/);
            let matches = 0;
            rows.forEach((row, i) => {
                const { name, path } = this.#projects[i]!;
                const text = `${name} ${path}`.toLowerCase();
                row.hidden = !words.every((word) => text.includes(word));
                matches += row.hidden ? 0 : 1;
            });
            no_match.hidden = matches > 0;
        });

        return html`${filter}
            <ul>
                ${rows}
            </ul>
            ${no_match}`;
    }
}

window.customElements.define("kc-boards-browser", KCBoardsBrowserElement);
