//! Settings › Project › Folders: the project's primary folder plus any extra folders added to it.
//!
//! A project may span several folders on disk (for example a frontend repo, a backend repo and a
//! shared docs folder). The server keeps the list on the project (`folders`), grants every session
//! of the project access to them, and tells the model about them; this section edits that list.

use opencode_kit::model::Project;
use opencode_ui::focus::FocusExt;
use opencode_ui::palette::Pal;
use rune::{El, Tx, col, icon, row, text};
use rune_theme_opencode::icons as ic;

use super::{COPY, Field, ProjectHost, TITLE, patch};
use crate::host::SettingsHost;

/// "Project folders" section of the project's General page.
pub(super) fn section<H: ProjectHost>(p: &Pal, x: &Project) -> El {
    let mut items: Vec<El> = Vec::with_capacity(x.folders.len() + 1);
    items.push(folder_row::<H>(p, &x.directory, true, x.id.clone()));
    for folder in &x.folders {
        items.push(folder_row::<H>(p, folder, false, x.id.clone()));
    }
    let list = col().key("settings-project-folders-list").w_full().gap(6.0).children(items);
    let add = add_button::<H>(p, x.id.clone());
    col()
        .key("setting-settings-project-folders")
        .w_full()
        .py(20.0)
        .gap(12.0)
        .child(
            col()
                .w_full()
                .gap(8.0)
                .child(text("Project folders").font(TITLE).color(p.text))
                .child(
                    text("Sessions in this project can read, search, and edit every folder listed here, wherever it lives on disk.")
                        .font(COPY)
                        .color(p.muted)
                        .wrap(),
                ),
        )
        .child(list)
        .child(add)
}

fn folder_row<H: ProjectHost>(p: &Pal, dir: &str, primary: bool, project_id: String) -> El {
    let base = row()
        .key(format!("settings-project-folder-{dir}"))
        .w_full()
        .min_h(34.0)
        .px(10.0)
        .py(6.0)
        .gap(8.0)
        .center_y()
        .radius(6.0)
        .fill(p.bg_base)
        .box_shadow(Pal::ring_in(p.border_muted))
        .child(icon(&ic::FOLDER, 14.0).color(p.icon_muted))
        .child(text(dir.to_owned()).font(super::HINT_CODE).color(p.text).grow(1.0).shrink().min_w(0.0).truncate());
    if primary {
        return base.child(text("Primary".to_owned()).font(COPY).color(p.muted));
    }
    let target = dir.to_owned();
    let remove = text("Remove".to_owned())
        .key(format!("settings-project-folder-remove-{dir}"))
        .role("button")
        .label("Remove".to_owned())
        .font(COPY)
        .color(p.muted)
        .radius(4.0)
        .px(6.0)
        .py(2.0)
        .focus_default(p)
        .hover(p.hover)
        .press(p.pressed)
        .on_press(move |s: &mut H, tx: &mut Tx| {
            tx.instant();
            let target = target.clone();
            <H as ProjectHost>::with_host_mut(s, |h| remove_folder(h, &project_id, &target));
        });
    base.child(remove)
}

fn add_button<H: ProjectHost>(p: &Pal, project_id: String) -> El {
    row()
        .key("settings-project-folders-add")
        .role("button")
        .label("Add folder".to_owned())
        .self_start()
        .h(28.0)
        .px(11.0)
        .gap(6.0)
        .center_y()
        .radius(6.0)
        .focus_default(p)
        .hover(p.hover)
        .press(p.pressed)
        .child(icon(&ic::PLUS, 16.0).color(p.icon_muted))
        .child(text("Add folder".to_owned()).font(COPY).color(p.text))
        .on_press(move |s: &mut H, tx: &mut Tx| {
            tx.instant();
            let project_id = project_id.clone();
            <H as ProjectHost>::with_host_mut(s, |h| h.pick_project_folder(&project_id, tx));
        })
}

fn remove_folder(host: &mut dyn SettingsHost, project_id: &str, folder: &str) {
    let server = host.active_server_key();
    let Some(project) = host.projects().iter().find(|p| p.id == project_id).cloned() else { return };
    let folders: Vec<String> = project
        .folders
        .iter()
        .filter(|f| !opencode_kit::path::same(opencode_kit::path::trim(f), opencode_kit::path::trim(folder)))
        .cloned()
        .collect();
    patch(host, server, project_id, Field::Folders, serde_json::json!({ "folders": folders }));
}
