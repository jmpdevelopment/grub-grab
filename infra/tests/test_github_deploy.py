"""The production deploy from GitHub Actions: when it may run, with which access, and with which settings."""

import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

INFRA = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(INFRA))

import check_settings  # noqa: E402

EXAMPLE = json.loads((INFRA / "settings.local.example.json").read_text())
GOOD = {
    **EXAMPLE,
    "googleClientId": "999-real.apps.googleusercontent.com",
    "domainName": "recipes.test",
    "hostedZoneId": "ZREALZONE",
    "notifyEmail": "owner@recipes.test",
    "contactEmail": "",
    "redirectDomains": [{"domainName": "recipes-two.test", "hostedZoneId": "ZOTHERZONE"}],
}


class CfnLoader(yaml.SafeLoader):
    """Reads CloudFormation's short tags (!Ref, !Sub...) as their plain values."""


def _plain(loader, tag, node):
    return loader.construct_scalar(node) if isinstance(node, yaml.ScalarNode) else loader.construct_sequence(node, deep=True)


CfnLoader.add_multi_constructor("!", _plain)


# ---- the settings check ---------------------------------------------------------------


def test_complete_settings_pass():
    assert check_settings.problems(GOOD, EXAMPLE) == []


@pytest.mark.parametrize("key", sorted(EXAMPLE))
def test_a_setting_left_out_is_refused(key):
    # Without domainName, for example, the deploy would succeed and take the site off its domain.
    found = check_settings.problems({k: v for k, v in GOOD.items() if k != key}, EXAMPLE)
    assert len(found) == 1 and key in found[0]


@pytest.mark.parametrize("key", ["dev", "domianName"])
def test_unknown_settings_are_refused(key):
    found = check_settings.problems({**GOOD, key: "true"}, EXAMPLE)
    assert len(found) == 1 and key in found[0]


@pytest.mark.parametrize("key", ["googleClientId", "notifyEmail", "contactEmail"])
def test_example_values_are_refused(key):
    found = check_settings.problems({**GOOD, key: EXAMPLE[key]}, EXAMPLE)
    assert len(found) == 1 and key in found[0]


def test_google_client_id_cannot_be_empty():
    found = check_settings.problems({**GOOD, "googleClientId": " "}, EXAMPLE)
    assert len(found) == 1 and "googleClientId" in found[0]


def test_private_values_are_masked_in_the_public_log():
    assert set(check_settings.private_values(GOOD)) == {
        "999-real.apps.googleusercontent.com",
        "recipes.test",
        "ZREALZONE",
        "owner@recipes.test",
        "recipes-two.test",
        "ZOTHERZONE",
    }


def run_main(tmp_path, text):
    path = tmp_path / "settings.local.json"
    path.write_text(text)
    return check_settings.main([str(path)])


def test_main_masks_and_accepts_good_settings(tmp_path, capsys):
    assert run_main(tmp_path, json.dumps(GOOD)) == 0
    assert "::add-mask::ZREALZONE" in capsys.readouterr().out.splitlines()


@pytest.mark.parametrize("text", ["", "private-but-not-json", "[]", "{}"])
def test_main_refuses_unusable_settings_without_printing_them(tmp_path, capsys, text):
    assert run_main(tmp_path, text) == 1
    out = capsys.readouterr().out
    assert "::error::" in out and "private-but-not-json" not in out


# ---- the workflow ---------------------------------------------------------------------


@pytest.fixture(scope="module")
def workflow():
    return yaml.safe_load((INFRA.parent / ".github" / "workflows" / "ci.yml").read_text())


def test_deploy_runs_only_from_main_after_every_check(workflow):
    deploy = workflow["jobs"]["deploy"]
    assert deploy["if"] == "github.event_name == 'push' && github.ref == 'refs/heads/main'"
    assert set(deploy["needs"]) == set(workflow["jobs"]) - {"deploy"}


def test_deploy_waits_in_the_production_environment(workflow):
    # The approval itself is a rule on this environment in GitHub's settings (see README).
    assert workflow["jobs"]["deploy"]["environment"] == "production"


def test_deploys_never_overlap_or_get_cut_off(workflow):
    assert workflow["jobs"]["deploy"]["concurrency"] == {"group": "production", "cancel-in-progress": False}


def test_only_the_deploy_job_can_ask_for_aws_access(workflow):
    assert workflow["permissions"] == {"contents": "read"}
    jobs = dict(workflow["jobs"])
    assert jobs.pop("deploy")["permissions"] == {"contents": "read", "id-token": "write"}
    assert not any("permissions" in job for job in jobs.values())


def test_deploy_checks_come_before_aws_access(workflow):
    steps = workflow["jobs"]["deploy"]["steps"]

    def position(text):
        return next(i for i, step in enumerate(steps) if text in step.get("run", "") + step.get("uses", ""))

    aws = position("aws-actions/configure-aws-credentials@")
    assert position("git ls-remote") < aws  # an old run can't put an old version live
    assert position("check_settings.py") < aws
    assert aws < position("./deploy.sh")


def steps_of(job):
    return [(step.get("run", ""), step.get("uses", ""), step.get("with", {})) for step in job["steps"]]


def test_the_website_is_built_without_aws_access(workflow):
    """Its hundreds of build packages run in the `web` job; the deploy job only gets the finished files."""
    (built,) = [w for _, uses, w in steps_of(workflow["jobs"]["web"]) if uses.startswith("actions/upload-artifact@")]
    (fetched,) = [w for _, uses, w in steps_of(workflow["jobs"]["deploy"]) if uses.startswith("actions/download-artifact@")]
    assert built["path"].rstrip("/") == fetched["path"].rstrip("/") == "web/dist"
    assert built["name"] == fetched["name"] and built["if-no-files-found"] == "error"
    runs = [run for run, _, _ in steps_of(workflow["jobs"]["deploy"])]
    assert "./deploy.sh --built" in runs
    assert not any("web" in run for run in runs)


def test_what_runs_with_aws_access_is_locked(workflow):
    runs = "\n".join(run for run, _, _ in steps_of(workflow["jobs"]["deploy"])) + (INFRA.parent / "deploy.sh").read_text()
    assert "npm install" not in runs
    for install in re.findall(r"pip install.*", runs):
        assert install == "pip install --require-hashes -r infra/requirements.lock.txt"
    lock = json.loads((INFRA / "package-lock.json").read_text())["packages"]
    assert lock["node_modules/aws-cdk"]["integrity"]


def test_ci_checks_the_tools_that_deploy(workflow):
    runs = "\n".join(run for run, _, _ in steps_of(workflow["jobs"]["infra"]))
    assert "npm install" not in runs
    assert "pip install --require-hashes -r infra/requirements.lock.txt" in runs


def test_actions_are_pinned_to_a_commit(workflow):
    """A tag can be moved to other code; a commit can't."""
    used = {uses for job in workflow["jobs"].values() for _, uses, _ in steps_of(job) if uses}
    assert used and all(re.search(r"@[0-9a-f]{40}$", uses) for uses in used)


@pytest.mark.parametrize("args, builds", [([], True), (["--built"], False)])
def test_deploy_script_builds_the_website_unless_told_it_is_built(tmp_path, args, builds):
    for folder in ("web", "infra", "bin"):
        (tmp_path / folder).mkdir()
    shutil.copy(INFRA.parent / "deploy.sh", tmp_path)
    for tool in ("npm", "npx"):
        stub = tmp_path / "bin" / tool
        stub.write_text(f'#!/bin/sh\necho "$(basename "$PWD"): {tool} $*" >> "$LOG"\n')
        stub.chmod(0o755)
    log = tmp_path / "log"
    env = {**os.environ, "PATH": f"{tmp_path / 'bin'}:{os.environ['PATH']}", "LOG": str(log)}
    subprocess.run([str(tmp_path / "deploy.sh"), *args, "-c", "x=y"], env=env, check=True, capture_output=True)
    ran = log.read_text().splitlines()
    assert ran == (["web: npm ci", "web: npm run build"] if builds else []) + [
        "infra: npm ci --ignore-scripts",
        "infra: npx --no-install cdk deploy --all --require-approval never -c x=y",
    ]


# ---- the AWS role ---------------------------------------------------------------------


@pytest.fixture(scope="module")
def role():
    template = yaml.load((INFRA / "github-deploy-role.yaml").read_text(), Loader=CfnLoader)
    return template["Parameters"], template["Resources"]["DeployRole"]["Properties"]


def test_only_this_repos_production_environment_can_use_the_role(role):
    parameters, properties = role
    (statement,) = properties["AssumeRolePolicyDocument"]["Statement"]
    assert statement["Action"] == "sts:AssumeRoleWithWebIdentity"
    assert statement["Condition"] == {
        "StringEquals": {
            "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
            "token.actions.githubusercontent.com:sub": "GitHubSubject",
        }
    }
    subject = parameters["GitHubSubject"]["Default"]
    assert subject.endswith(":environment:production") and "*" not in subject


def test_the_role_can_only_deploy_through_cdk(role):
    _, properties = role
    (policy,) = properties["Policies"]
    (statement,) = policy["PolicyDocument"]["Statement"]
    assert statement["Action"] == "sts:AssumeRole"
    assert statement["Resource"] == "arn:${AWS::Partition}:iam::${AWS::AccountId}:role/cdk-*-${AWS::AccountId}-*"
