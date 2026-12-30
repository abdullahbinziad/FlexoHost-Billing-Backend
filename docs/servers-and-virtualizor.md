# Servers and Virtualizor

Each server type has one module in `src/modules/server/modules/`, listed in `registry.ts`. Now: cPanel/WHM and Virtualizor.
To add a type, write a module and add it to the registry, then add it to `src/constants/serverModules.ts` in the frontend.

## How a server is picked

An order goes to an enabled server that has the product's module type, server group and the ordered location, and has
free capacity. If none matches, the order fails and staff get an alert. It is never sent to another server.
The group's fill type decides which matching server is used.

## Set up Virtualizor

1. In the Virtualizor admin panel, create an API key and password. Allow the IP of the billing backend, and allow the
   backend to reach port 4085.
2. Admin → Hosting Server Config → Add New Server. Choose Virtualizor, enter the key and password, and save.
3. Press **Test**, then **Sync** to load the plans.
4. Create a product with type VPS. Choose the server group, the plan and at least one operating system.

After payment, the provisioning worker creates the VPS. The hostname is unique per service, so a retry links a VPS that
was already created instead of making a second one. The first root password is stored encrypted, shown on the customer's
VPS page, and never emailed.

## Before you deploy

- Every product needs an enabled server of its module type in its server group. Before this version, a wrong group
  silently used any server.
- `ENCRYPTION_KEY` must be set. Server passwords saved as plain text are encrypted at the first start.
- Virtualizor was tested against a mock only. Make one test VPS on the real panel first: create, stop, start, suspend,
  terminate.
