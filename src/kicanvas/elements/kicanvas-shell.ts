/*
    Copyright (c) 2023 Alethea Katherine Flowers.
    Published under the standard MIT License.
    Full text available at: https://opensource.org/licenses/MIT
*/

import { later } from "../../base/async";
import { DropTarget } from "../../base/dom/drag-drop";
import { FilePicker } from "../../base/dom/file-picker";
import { CSS, attribute, html, query } from "../../base/web-components";
import { KCUIElement, KCUIIconElement } from "../../kc-ui";
import { sprites_url } from "../icons/sprites";
import { Project } from "../project";
import {
    ForbiddenError,
    NotFoundError,
    UnauthorizedError,
} from "../services/api-error";
import { GitHub } from "../services/github";
import { GitHubAuth, github_auth } from "../services/github-auth";
import { GitHubFileSystem } from "../services/github-vfs";
import { CodebergFileSystem } from "../services/codeberg-vfs";
import { FetchFileSystem, type IFileSystem } from "../services/vfs";
import type { KCBoardsBrowserElement } from "./common/boards-browser";
import { KCBoardAppElement } from "./kc-board/app";
import { KCSchematicAppElement } from "./kc-schematic/app";

import kc_ui_styles from "../../kc-ui/kc-ui.css";
import shell_styles from "./kicanvas-shell.css";

import "../icons/sprites";
import "./common/boards-browser";
import "./common/project-panel";

// Setup KCUIIconElement to use icon sprites.
KCUIIconElement.sprites_url = sprites_url;

/**
 * <kc-kicanvas-shell> is the main entrypoint for the standalone KiCanvas
 * application: It's the thing you see when you go to kicanvas.org.
 *
 * The shell is responsible for managing the currently loaded Project and
 * switching between the different viewer apps (<kc-schematic-app>,
 * <kc-board-app>).
 *
 * This is a simplified version of the subtree:
 *
 * <kc-kicanvas-shell>
 *   <kc-ui-app>
 *     <kc-project-panel>
 *     <kc-schematic-app>
 *       <kc-schematic-viewer>
 *       <kc-ui-activity-side-bar>
 *     <kc-board-app>
 *       <kc-board-viewer>
 *       <kc-ui-activity-side-bar>
 *
 */
class KiCanvasShellElement extends KCUIElement {
    static override styles = [
        ...KCUIElement.styles,
        // TODO: Find a better way to handle these two styles.
        new CSS(kc_ui_styles),
        new CSS(shell_styles),
    ];

    project: Project = new Project();

    #schematic_app: KCSchematicAppElement;
    #board_app: KCBoardAppElement;

    constructor() {
        super();
        this.provideContext("project", this.project);
    }

    @attribute({ type: Boolean })
    public loading: boolean;

    @attribute({ type: Boolean })
    public loaded: boolean;

    @attribute({ type: String })
    public src: string;

    @query(`input[name="link"]`, true)
    public link_input: HTMLInputElement;

    @query(`button[name="open_local"]`, true)
    public open_file_button: HTMLButtonElement;

    @query(`p.status`, true)
    public status_message: HTMLParagraphElement;

    @query(`p.auth`, true)
    public auth_panel: HTMLParagraphElement;

    @query(`kc-boards-browser`, true)
    public boards_browser: KCBoardsBrowserElement;

    /** The repo link currently being viewed, kept across sign in. */
    #current_repo?: string;

    override initialContentCallback() {
        // Optional "Sign in with GitHub" for private repos, see
        // services/github-auth.ts. Both values are public.
        const client_id = this.getAttribute("github-client-id");
        const auth_url = this.getAttribute("github-auth-url");
        if (client_id && auth_url) {
            github_auth.configure({ client_id, auth_url });
        }

        later(async () => {
            if (
                github_auth.enabled &&
                GitHubAuth.is_callback(window.location.href)
            ) {
                try {
                    const return_to = await github_auth.handle_callback(
                        window.location.href,
                    );
                    window.history.replaceState(null, "", return_to);
                } catch (e) {
                    console.error(e);
                    // Drop ?code=&state= so a reload doesn't retry.
                    const location = new URL(window.location.href);
                    for (const key of [
                        "code",
                        "state",
                        "error",
                        "error_description",
                        "error_uri",
                    ]) {
                        location.searchParams.delete(key);
                    }
                    window.history.replaceState(null, "", location);
                    this.show_status(
                        `GitHub sign in failed: ${(e as Error).message}`,
                    );
                }
            }

            this.update_auth_panel();

            const url_params = new URLSearchParams(document.location.search);

            const urls = [
                ...url_params.getAll("github"),
                ...url_params.getAll("repo"),
            ];

            // Only load the first URL
            const url = urls[0];

            if (this.src) {
                const vfs = new FetchFileSystem([this.src]);
                await this.setup_project(vfs);
                return;
            }

            if (url) {
                this.#current_repo = url;
                const vfs = await this.load_repo(url);
                if (!vfs) {
                    return;
                }

                await this.setup_project(vfs);
                return;
            }

            this.update_boards_browser();

            new DropTarget(this, async (fs) => {
                await this.setup_project(fs);
            });
        });

        this.link_input.addEventListener("input", async (e) => {
            const link = this.link_input.value;
            const vfs = await this.load_repo(link);

            if (!vfs) {
                // TODO: show error message: invaild URL
                console.error(`Invalid URL: ${link}`);
                return;
            }

            this.#current_repo = link;
            await this.setup_project(vfs);

            const location = new URL(window.location.href);
            location.searchParams.set("repo", link);
            window.history.pushState(null, "", location);
        });

        this.open_file_button.addEventListener("click", async (e) => {
            FilePicker.pick(async (vfs) => {
                await this.setup_project(vfs);
            });
        });
    }

    private async load_repo(url: string): Promise<IFileSystem | null> {
        return (
            (await GitHubFileSystem.fromURLs(url)) ??
            (await CodebergFileSystem.fromURLs(url))
        );
    }

    private async setup_project(vfs: IFileSystem) {
        this.loaded = false;
        this.loading = true;
        this.show_status(null);

        try {
            await vfs.setup();
            await this.project.load(vfs);
            this.project.set_active_page(this.project.first_page);
            this.loaded = true;
        } catch (e) {
            console.error(e);
            this.show_load_error(e);
        } finally {
            this.loading = false;
        }
    }

    private show_load_error(e: unknown) {
        const is_access_error =
            e instanceof NotFoundError ||
            e instanceof ForbiddenError ||
            e instanceof UnauthorizedError;

        if (is_access_error && github_auth.enabled) {
            if (!github_auth.signed_in) {
                this.show_status(
                    "Couldn't open this repository. If it's private, sign in with GitHub below.",
                );
            } else {
                this.show_status(
                    "Couldn't open this repository. Either your GitHub account can't access it, or the KiCanvas GitHub App isn't installed on it.",
                );
            }
            this.update_auth_panel();
            return;
        }

        this.show_status(`Couldn't load this project: ${(e as Error).message}`);
    }

    private show_status(message: string | null) {
        this.status_message.textContent = message ?? "";
        this.status_message.hidden = !message;
    }

    /** URL to come back to after signing in: this page, with the repo. */
    private return_url(): string {
        const location = new URL(window.location.href);
        if (this.#current_repo) {
            location.searchParams.set("repo", this.#current_repo);
        }
        return location.toString();
    }

    /**
     * List the boards in the repo given by the optional boards-repo
     * attribute, a GitHub link such as
     * https://github.com/owner/repo/tree/HEAD/boards. If sign in is
     * configured the list is only shown to people who are signed in.
     */
    private async update_boards_browser() {
        const repo_url = this.getAttribute("boards-repo");
        const browser = this.boards_browser;
        browser.hidden =
            !repo_url || (github_auth.enabled && !github_auth.signed_in);
        if (!repo_url || browser.hidden) {
            return;
        }

        try {
            await browser.load(repo_url);
        } catch (e) {
            console.error(e);
            browser.hidden = true;
            // Don't cover up the outcome of something the user did since.
            if (!this.loading && !this.loaded) {
                this.show_load_error(e);
            }
        }
    }

    private update_auth_panel() {
        const panel = this.auth_panel;
        panel.replaceChildren();
        panel.hidden = !github_auth.enabled;
        if (!github_auth.enabled) {
            return;
        }

        const button = document.createElement("button");
        button.className = "link_button";

        if (!github_auth.signed_in) {
            button.textContent = "Sign in with GitHub";
            button.addEventListener("click", () => {
                github_auth.sign_in(this.return_url()).catch((e) => {
                    console.error(e);
                    this.show_status(
                        `GitHub sign in failed: ${(e as Error).message}`,
                    );
                });
            });
            panel.append(button, " to view private repositories.");
            return;
        }

        const who = document.createElement("span");
        who.textContent = "Signed in to GitHub";
        button.textContent = "sign out";
        button.addEventListener("click", () => {
            github_auth.sign_out();
            this.update_auth_panel();
            this.update_boards_browser();
        });
        panel.append(who, " · ", button);

        new GitHub()
            .get_user()
            .then((user) => {
                who.textContent = `Signed in to GitHub as ${user.login}`;
            })
            .catch((e) => {
                // e.g. the refresh token expired and we got signed out.
                console.warn(e);
                if (!github_auth.signed_in) {
                    this.update_auth_panel();
                }
            });
    }

    override render() {
        this.#schematic_app = html`
            <kc-schematic-app controls="full"></kc-schematic-app>
        ` as KCSchematicAppElement;
        this.#board_app = html`
            <kc-board-app controls="full"></kc-board-app>
        ` as KCBoardAppElement;

        return html`
            <kc-ui-app>
                <section class="overlay">
                    <h1>
                        <img src="images/kicanvas.png" />
                        KiCanvas
                    </h1>
                    <p class="intro">
                        KiCanvas is an
                        <strong>interactive</strong>
                        ,
                        <strong>browser-based</strong>
                        viewer for KiCad schematics and boards. You can learn
                        more from the
                        <a href="https://kicanvas.org/home" target="_blank"
                            >docs</a
                        >. It's in
                        <strong>alpha</strong>
                        so please
                        <a
                            href="https://github.com/theacodes/kicanvas/issues/new/choose"
                            target="_blank">
                            report any bugs</a
                        >!
                    </p>
                    <kc-boards-browser hidden></kc-boards-browser>
                    <input
                        name="link"
                        type="text"
                        placeholder="Paste a GitHub/Codeberg link..."
                        autofocus />
                    <p>
                        or drag & drop your KiCad files, or<button
                            name="open_local"
                            class="link_button">
                            open from local
                        </button>
                    </p>
                    <p class="status" hidden></p>
                    <p class="auth" hidden></p>
                    <p class="note">
                        KiCanvas is
                        <a
                            href="https://github.com/theacodes/kicanvas"
                            target="_blank"
                            >free & open source</a
                        >
                        and supported by
                        <a
                            href="https://github.com/theacodes/kicanvas#special-thanks"
                            >community donations</a
                        >
                        with significant support from
                        <a href="https://partsbox.com/" target="_blank"
                            >PartsBox</a
                        >,
                        <a href="https://blues.io/" target="_blank">Blues</a>,
                        <a href="https://blog.mithis.net/" target="_blank"
                            >Mithro</a
                        >,
                        <a href="https://github.com/jeremysf">Jeremy Gordon</a>,
                        &
                        <a href="https://github.com/jamesneal" target="_blank"
                            >James Neal</a
                        >. KiCanvas runs entirely within your browser, so your
                        files don't ever leave your machine.
                    </p>
                    <p class="github">
                        <a
                            href="https://github.com/theacodes/kicanvas"
                            target="_blank"
                            title="Visit on GitHub">
                            <img src="images/github-mark-white.svg" />
                        </a>
                    </p>
                </section>
                <main>${this.#schematic_app} ${this.#board_app}</main>
            </kc-ui-app>
        `;
    }
}

window.customElements.define("kc-kicanvas-shell", KiCanvasShellElement);
