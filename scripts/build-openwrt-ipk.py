#!/usr/bin/env python3
"""Create a small, deterministic OpenWrt .ipk from a staged root directory."""

from __future__ import annotations

import argparse
import gzip
import io
import os
import tarfile
import time
from pathlib import Path


def tar_gz(files: list[tuple[Path, str]]) -> bytes:
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w:gz", format=tarfile.PAX_FORMAT, compresslevel=9) as archive:
        for source, target in sorted(files, key=lambda item: item[1]):
            info = archive.gettarinfo(str(source), arcname=target)
            info.uid = 0
            info.gid = 0
            info.uname = "root"
            info.gname = "root"
            info.mtime = 0
            if source.is_file():
                info.mode = 0o600 if target == "./etc/config/forwardx" else 0o644
                if target in {"./preinst", "./postinst", "./prerm", "./postrm"} or target.startswith("./etc/init.d/") or target.startswith("./usr/local/bin/"):
                    info.mode = 0o755
                with source.open("rb") as handle:
                    archive.addfile(info, handle)
            else:
                info.mode = 0o755
                archive.addfile(info)
    return out.getvalue()


def control_tar(control: str, preinst: str | None, postinst: str | None, conffiles: list[str]) -> bytes:
    entries: list[tuple[Path, str]] = []
    temporary: list[Path] = []
    try:
        root = Path(control).parent / (Path(control).stem + ".control-tmp")
        root.mkdir(parents=True, exist_ok=True)
        control_path = root / "control"
        control_path.write_bytes(Path(control).read_bytes().replace(b"\r\n", b"\n"))
        entries.append((root, "."))
        entries.append((control_path, "./control"))
        for name, content in (("preinst", preinst), ("postinst", postinst)):
            if content:
                path = root / name
                path.write_bytes(content.replace("\r\n", "\n").encode("utf-8"))
                path.chmod(0o755)
                entries.append((path, f"./{name}"))
        if conffiles:
            path = root / "conffiles"
            path.write_bytes(("\n".join(conffiles) + "\n").encode("utf-8"))
            entries.append((path, "./conffiles"))
        return tar_gz(entries)
    finally:
        try:
            root = Path(control).parent / (Path(control).stem + ".control-tmp")
            for path in root.iterdir():
                path.unlink()
            root.rmdir()
        except OSError:
            pass


def write_ipk(output: Path, control_data: bytes, data_data: bytes) -> None:
    output.parent.mkdir(parents=True, exist_ok=True)
    # OpenWrt 24.x opkg accepts the current tar based IPK container. Older
    # Debian style ar containers are rejected by the 24.x package manager.
    with tarfile.open(output, mode="w:gz", format=tarfile.GNU_FORMAT, compresslevel=9) as archive:
        for name, payload in (("./debian-binary", b"2.0\n"), ("./control.tar.gz", control_data), ("./data.tar.gz", data_data)):
            info = tarfile.TarInfo(name)
            info.size = len(payload)
            info.mode = 0o644
            info.uid = 0
            info.gid = 0
            info.mtime = 0
            archive.addfile(info, io.BytesIO(payload))


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--name", required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--architecture", default="all")
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--depends", default="")
    parser.add_argument("--description", default="ForwardX package")
    parser.add_argument("--preinst", type=Path)
    parser.add_argument("--postinst", type=Path)
    parser.add_argument("--conffile", action="append", default=[])
    args = parser.parse_args()

    conffiles = []
    for value in args.conffile:
        normalized = value.replace("\\", "/")
        marker = "/etc/"
        if marker in normalized and not normalized.startswith("/"):
            normalized = normalized[normalized.find(marker):]
        conffiles.append(normalized)

    control_path = args.output.with_suffix(".control")
    fields = [
        f"Package: {args.name}",
        f"Version: {args.version}",
        f"Architecture: {args.architecture}",
        "Section: net",
        "Priority: optional",
        "Maintainer: ForwardX",
        "License: AGPL-3.0-only",
        "Installed-Size: 1",
    ]
    if args.depends:
        fields.append(f"Depends: {args.depends}")
    fields.extend([f"Description: {args.description}", " ForwardX OpenWrt package."])
    control_path.write_bytes(("\n".join(fields) + "\n").encode("utf-8"))
    preinst = args.preinst.read_text(encoding="utf-8") if args.preinst else None
    postinst = args.postinst.read_text(encoding="utf-8") if args.postinst else None
    try:
        files = []
        for path in sorted(args.root.rglob("*")):
            relative = str(path.relative_to(args.root)).replace(os.sep, "/")
            files.append((path, "./" + relative))
        data_data = tar_gz(files)
        control_data = control_tar(str(control_path), preinst, postinst, conffiles)
        write_ipk(args.output, control_data, data_data)
    finally:
        control_path.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
