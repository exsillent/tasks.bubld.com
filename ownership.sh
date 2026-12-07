#!/bin/bash
# CodePipeline's native CodeDeploy action has no FileExistsBehavior option
# (only ApplicationName/DeploymentGroupName), so every deploy defaults to
# DISALLOW and fails the moment any file from a prior deploy already
# exists at the destination. Clearing it here, before Install copies the
# new revision in, means there's never anything to conflict with.
#
# Only the incoming folder is cleared -- the live site runs from
# /home/tasksapp/releases/ (via the public_html symlink) and the SQLite
# database lives in /home/tasksapp/data/, so neither is touched (task #339).
rm -rf /home/tasksapp/incoming
mkdir -p /home/tasksapp/incoming
