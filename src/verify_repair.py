"""Verify the app's repair commit before signing in to Salesforce."""

from os import environ

from source_run import request, signed_attempt

if __name__ == "__main__":
    signed_attempt(request, environ["HEAD_SHA"], environ["NIMBA_REPAIR_BOT"])
