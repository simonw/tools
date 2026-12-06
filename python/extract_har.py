# /// script
# requires-python = ">=3.12"
# dependencies = [
#     "click",
# ]
# ///

import json
import zipfile
import zlib
from pathlib import Path
import click
import mimetypes
from urllib.parse import urlparse

# Errors zipfile can raise while reading a damaged member
# (CRC mismatch, corrupt or truncated deflate stream).
MEMBER_READ_ERRORS = (zipfile.BadZipFile, zlib.error, EOFError)


def get_extension_for_mimetype(mimetype):
    """Get the most common file extension for a given MIME type."""
    ext = mimetypes.guess_extension(mimetype)
    if ext:
        return ext

    # Fallback mappings for common types
    fallbacks = {
        "application/json": ".json",
        "image/svg+xml": ".svg",
        "text/html": ".html",
        "text/css": ".css",
        "application/javascript": ".js",
    }
    return fallbacks.get(mimetype, ".bin")


def _object_field(obj, key, where):
    """Return obj[key] as a dict: missing or null means {}, other types are errors."""
    value = obj.get(key)
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise click.ClickException(
            f"Invalid HAR in har.har: {where}.{key} must be an object"
        )
    return value


def extract_path_from_url(url):
    """Convert a URL into a filesystem path, preserving the path structure."""
    parsed = urlparse(url)
    path = parsed.path.lstrip("/")

    # Handle empty paths
    if not path:
        path = "index"

    # Remove trailing slashes
    path = path.rstrip("/")

    return path


@click.command()
@click.argument("harzip", type=click.Path(exists=True, dir_okay=False))
@click.argument("mimetypes", nargs=-1, required=True)
@click.option(
    "-o",
    "--output",
    type=click.Path(),
    default=".",
    help="Output directory for extracted files",
)
@click.option(
    "--paths",
    is_flag=True,
    help="Use URL paths for filenames instead of original names",
)
@click.option(
    "--pretty-json",
    is_flag=True,
    help="Pretty print JSON files with 2-space indentation",
)
def extract_har(harzip, mimetypes, output, paths, pretty_json):
    """Extract files of specified MIME types from a HAR archive."""
    output_dir = Path(output)
    output_dir.mkdir(parents=True, exist_ok=True)

    try:
        archive = zipfile.ZipFile(harzip)
    except zipfile.BadZipFile as exc:
        raise click.ClickException(f"Invalid ZIP archive: {harzip}") from exc
    except OSError as exc:
        raise click.ClickException(f"Could not open {harzip}: {exc}") from exc

    with archive as zf:
        # Read the HAR JSON file
        try:
            har_bytes = zf.read("har.har")
        except KeyError as exc:
            raise click.ClickException("har.har not found in archive") from exc
        except MEMBER_READ_ERRORS as exc:
            raise click.ClickException(f"Invalid ZIP archive: {harzip}") from exc
        try:
            har_content = json.loads(har_bytes)
        except ValueError as exc:
            # Covers json.JSONDecodeError and undecodable (non-UTF) bytes
            raise click.ClickException("Invalid JSON in har.har") from exc
        if not isinstance(har_content, dict):
            raise click.ClickException("Invalid HAR in har.har: expected a JSON object")

        log = har_content.get("log", {})
        if not isinstance(log, dict):
            raise click.ClickException("Invalid HAR in har.har: log must be an object")
        entries = log.get("entries", [])
        if not isinstance(entries, list):
            raise click.ClickException(
                "Invalid HAR in har.har: log.entries must be a list"
            )

        # Process each entry
        for index, entry in enumerate(entries):
            if not isinstance(entry, dict):
                raise click.ClickException(
                    f"Invalid HAR in har.har: log.entries[{index}] must be an object"
                )
            where = f"log.entries[{index}]"
            response = _object_field(entry, "response", where)
            content = _object_field(response, "content", f"{where}.response")

            # Check if this entry matches our MIME type filter
            if content.get("mimeType") not in mimetypes:
                continue

            # Get the file reference and URL
            file_ref = content.get("_file")
            if not file_ref:
                continue

            request_url = _object_field(entry, "request", where).get("url", "")

            try:
                # Extract the file
                file_content = zf.read(file_ref)

                if paths:
                    # Use URL path for filename
                    path = extract_path_from_url(request_url)
                    # Add appropriate extension if not present
                    if not Path(path).suffix:
                        path += get_extension_for_mimetype(content["mimeType"])
                    outpath = output_dir / path
                else:
                    # Use original filename
                    outpath = output_dir / file_ref

                # Ensure parent directories exist
                outpath.parent.mkdir(parents=True, exist_ok=True)

                # Handle JSON pretty printing if requested
                if pretty_json and content["mimeType"] == "application/json":
                    try:
                        json_data = json.loads(file_content)
                        file_content = json.dumps(json_data, indent=2).encode("utf-8")
                    except json.JSONDecodeError:
                        click.echo(
                            f"Warning: Could not pretty print {outpath} - invalid JSON",
                            err=True,
                        )

                # Write the file
                outpath.write_bytes(file_content)
                click.echo(f"Extracted: {outpath}")

            except KeyError:
                click.echo(f"Warning: File {file_ref} not found in archive", err=True)
                continue
            except MEMBER_READ_ERRORS as exc:
                raise click.ClickException(
                    f"Invalid ZIP archive: {harzip} (could not read {file_ref})"
                ) from exc


if __name__ == "__main__":
    extract_har()
