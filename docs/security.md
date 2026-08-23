# Security model

Untrusted Python is sent to a dedicated runner container. In the supplied Compose profile that container:

- has no outbound network because it only joins an internal Docker network;
- runs as an unprivileged user with all Linux capabilities dropped;
- uses a read-only root filesystem and bounded temporary filesystem;
- has CPU, memory, process-count, time, input, and output limits;
- launches Python with isolated mode (`-I`) and a minimal environment.

This is defense in depth, not a perfect hostile multi-tenant boundary. A public deployment should replace the runner with Firecracker, gVisor, Kata Containers, or a managed sandbox, create one sandbox per execution, apply seccomp/AppArmor, and rotate the container after each task.

The model worker is separate because it needs outbound access to the model provider. Never execute user code in that worker container.

## MCP egress

The MCP adapter requires HTTPS by default, supports an explicit hostname allowlist, blocks private and loopback IP literals unless allowlisted, and loads authorization values indirectly from environment variables. Production deployments should additionally enforce DNS-aware egress policy at the network layer because application-level URL validation alone cannot fully prevent DNS rebinding.

MCP tool annotations such as `idempotentHint` are treated as hints, not authorization. Workflow policy and the ForgeFlow tool-call ledger remain authoritative.
