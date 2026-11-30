//! File system calls Node and Effect do not offer.

use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Error, Status, Task};
use napi_derive::napi;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// Tells apart the staged files of copies running at once in this process.
static STAGED: AtomicU64 = AtomicU64::new(0);

pub struct CopyFile {
    from: String,
    to: String,
}

impl Task for CopyFile {
    type Output = ();
    type JsValue = ();

    fn compute(&mut self) -> napi::Result<()> {
        copy(Path::new(&self.from), Path::new(&self.to))
            .map_err(|error| Error::new(Status::GenericFailure, error.to_string()))
    }

    fn resolve(&mut self, _env: Env, _output: ()) -> napi::Result<()> {
        Ok(())
    }
}

/// Copies the file `from` to `to`, replacing `to`, on a libuv worker thread. The copy shares the
/// source's disk blocks where the file system can clone: `std::fs::copy` uses `fclonefileat` on
/// macOS (APFS), `copy_file_range` on Linux (a reflink on btrfs and XFS) and `CopyFileExW` on
/// Windows (block cloning on ReFS and Dev Drive). It keeps the file's permissions and times.
#[napi(ts_return_type = "Promise<void>")]
pub fn copy_file(from: String, to: String) -> AsyncTask<CopyFile> {
    AsyncTask::new(CopyFile { from, to })
}

/// `fclonefileat` refuses an existing destination and `std::fs::copy` then writes every byte, so the
/// copy goes to a new sibling file first and replaces `to` by rename.
fn copy(from: &Path, to: &Path) -> io::Result<()> {
    let staged = staged_path(to)?;
    let copied = fs::copy(from, &staged)
        .and_then(|_| keep_times(from, &staged))
        .and_then(|_| fs::rename(&staged, to));
    if copied.is_err() {
        let _ = fs::remove_file(&staged);
    }
    copied
}

fn staged_path(to: &Path) -> io::Result<PathBuf> {
    let name = to.file_name().ok_or_else(|| {
        io::Error::new(io::ErrorKind::InvalidInput, "destination has no file name")
    })?;
    let mut staged = name.to_os_string();
    staged.push(format!(
        ".{}.{}.copying",
        std::process::id(),
        STAGED.fetch_add(1, Ordering::Relaxed)
    ));
    Ok(to.with_file_name(staged))
}

/// `copy_file_range` leaves the new file's times at now; a clone and `CopyFileExW` keep them.
#[cfg(unix)]
fn keep_times(from: &Path, to: &Path) -> io::Result<()> {
    let source = fs::metadata(from)?;
    let times = fs::FileTimes::new()
        .set_accessed(source.accessed()?)
        .set_modified(source.modified()?);
    fs::File::open(to)?.set_times(times)
}

#[cfg(not(unix))]
fn keep_times(_from: &Path, _to: &Path) -> io::Result<()> {
    Ok(())
}
