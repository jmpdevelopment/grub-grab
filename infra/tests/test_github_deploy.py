"""The production deploy from GitHub Actions: when it may run, with which access, and with which settings."""

import json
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
