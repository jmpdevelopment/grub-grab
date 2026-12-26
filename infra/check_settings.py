#!/usr/bin/env python3
"""Check the settings file before GitHub Actions deploys production (see .github/workflows/ci.yml).

A setting that's missing doesn't stop `cdk deploy`: without domainName, say, it would take the site off its
domain. So every setting in settings.local.example.json has to be there, even if it's empty. The Actions log is
public, so this also has GitHub hide the private values, and never prints one itself.
"""

import json
import sys
from pathlib import Path

EXAMPLE = Path(__file__).with_name("settings.local.example.json")
PRIVATE = ["googleClientId", "domainName", "hostedZoneId", "notifyEmail", "contactEmail", "anthropicAwsWorkspaceId"]
NOT_FROM_EXAMPLE = ["googleClientId", "notifyEmail", "contactEmail"]


def problems(settings: dict, example: dict) -> list[str]:
    found = [f"{key} is missing. Add it, empty if you don't use it." for key in example if key not in settings]
    found += [f"{key} isn't a production setting. Remove it." for key in settings if key not in example]
    found += [
        f"{key} still has the example value." for key in NOT_FROM_EXAMPLE if key in settings and settings[key] == example[key]
    ]
    if "googleClientId" in settings and not str(settings["googleClientId"] or "").strip():
        found.append("googleClientId is empty.")
    return found


def private_values(settings: dict) -> list[str]:
    entries = [settings, *(settings.get("redirectDomains") or [])]
    return [str(entry[key]) for entry in entries for key in PRIVATE if entry.get(key)]


def main(args: list[str]) -> int:
    try:
        settings = json.loads(Path(args[0]).read_text())
    except json.JSONDecodeError:
        settings = None
    if not isinstance(settings, dict):
        print("::error::The production settings aren't a JSON object. Is the PRODUCTION_SETTINGS secret set?")
        return 1
    found = problems(settings, json.loads(EXAMPLE.read_text()))
    for problem in found:
        print(f"::error::Production settings: {problem}")
    if found:
        return 1
    for value in private_values(settings):
        print(f"::add-mask::{value}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
