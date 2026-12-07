"""Exercise the public wire using a2a-sdk==1.4.0 and the synthetic workerd fixture."""

import asyncio
import os
import sys
from importlib.metadata import version

import httpx
from google.protobuf.json_format import MessageToDict, ParseDict

from a2a.client import ClientConfig, ClientFactory
from a2a.types import CancelTaskRequest, GetTaskRequest, ListTasksRequest, SendMessageRequest
from a2a.utils.errors import TaskNotFoundError


async def main(loopback, api):
    assert version("a2a-sdk") == "1.4.0"
    seen = []

    async with httpx.AsyncClient(base_url=loopback, trust_env=False) as local:
        async def route(request):
            # Preserve discovery and the advertised URL in the SDK; only route
            # its HTTP requests over the synthetic loopback bridge.
            assert str(request.url).startswith(api + "/")
            headers = dict(request.headers)
            headers.pop("host", None)
            if request.method == "GET":
                assert request.url.path == "/.well-known/agent-card.json"
                assert "authorization" not in headers
            else:
                assert request.url.path == "/a2a"
                assert headers["a2a-version"] == "1.0"
            seen.append(request.method)
            return await local.request(request.method, request.url.raw_path.decode(),
                                       headers=headers, content=await request.aread())

        async with httpx.AsyncClient(transport=httpx.MockTransport(route)) as http:
            factory = ClientFactory(ClientConfig(httpx_client=http))
            client = await factory.create_from_url(api)
            http.headers["Authorization"] = "Bearer " + os.environ["A2A_AUTH_TOKEN"]
            for thread_id, expected in [
                ("thread-2", {"found": True, "threadId": "thread-2", "state": "triaged"}),
                ("thread-outside-tenant", {"found": False}),
            ]:
                request = ParseDict({"message": {
                    "messageId": "sdk-fixture", "role": "ROLE_USER", "parts": [{"data": {"threadId": thread_id}}]
                }}, SendMessageRequest())
                events = [event async for event in client.send_message(request)]
                assert len(events) == 1 and events[0].HasField("message")
                assert MessageToDict(events[0].message.parts[0].data) == expected
            listing = await client.list_tasks(ListTasksRequest())
            assert not listing.tasks and listing.page_size == 50 and listing.total_size == 0
            for call, request in [(client.get_task, GetTaskRequest(id="thread-2")),
                                  (client.cancel_task, CancelTaskRequest(id="thread-2"))]:
                try:
                    await call(request)
                except TaskNotFoundError:
                    pass
                else:
                    raise AssertionError("Expected a standard TaskNotFoundError")
    assert seen == ["GET", "POST", "POST", "POST", "POST", "POST"]
    print("a2a-sdk 1.4.0: discovery, JSONRPC 1.0 negotiation and all four core methods passed")


if __name__ == "__main__":
    asyncio.run(main(*sys.argv[1:]))
