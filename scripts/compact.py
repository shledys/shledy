"""Repack the exact release ZIP for Windows tar with XZ support."""
from pathlib import Path
import hashlib
import io
import sys
import tarfile
import zipfile


def compact(archive):
    target = archive.with_suffix('.tar.xz')
    with zipfile.ZipFile(archive) as src, tarfile.open(target, 'w:xz', preset=3) as dest:
        for item in src.infolist():
            info = tarfile.TarInfo(item.filename)
            info.size = item.file_size
            dest.addfile(info, io.BytesIO(src.read(item)))
    return target, hashlib.sha256(target.read_bytes()).hexdigest()


if __name__ == '__main__':
    print(*compact(Path(sys.argv[1])))
