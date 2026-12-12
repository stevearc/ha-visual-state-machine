# Visual State Machine for Home Assistant

Build Home Assistant automations as state machines, in a visual editor. Each **state** has actions that run
when the machine enters it, and each **transition** between states has triggers and conditions. They're set
up with Home Assistant's own automation editors, and each machine is a `select` entity that dashboards and
other automations can use.

> [!WARNING]
> This is a fully vibe-coded project built for personal use.

<img width="2800" height="1700" alt="climate" src="https://github.com/user-attachments/assets/08c5ee7f-c0da-4c60-9bc3-04f5ad45c2f7" />

<img width="2800" height="1700" alt="transition" src="https://github.com/user-attachments/assets/89def3e4-ed5e-42e1-bd9e-c80fde9c4b25" />

## Installation

Requires Home Assistant 2026.12 or newer.

### From the Marketplace

Home Assistant's [Marketplace](https://www.home-assistant.io/integrations/marketplace/) (formerly HACS) can
install this from its GitHub link. It asks you to connect a GitHub account the first time you add a link.

1. Open this repository in your Marketplace:

   [![Open this repository in your Marketplace](https://my.home-assistant.io/badges/marketplace_repository.svg)](https://my.home-assistant.io/redirect/marketplace_repository/?owner=stevearc&repository=ha-visual-state-machine&category=integration)

   Or go to **Settings → Marketplace**, select **Add from link**, enter
   `https://github.com/stevearc/ha-visual-state-machine`, and open it from the list.
2. Select **Install**, and restart Home Assistant if it asks you to.
3. Go to **Settings → Devices & services → Add integration** and add **Visual State Machine**.

Admins then have a **State Machines** panel in the sidebar. New versions show up under **Settings → Updates**.

### Manually

1. Download `state_machine.zip` from the
   [latest release](https://github.com/stevearc/ha-visual-state-machine/releases/latest). (The source
   archives don't include the built panel.)
2. Extract it into `custom_components/state_machine/` in Home Assistant's config directory, so that
   `manifest.json` is at `custom_components/state_machine/manifest.json`.
3. Restart Home Assistant and add the integration, as in step 3 above.

To update, replace the directory's contents with the new release's and restart.

## Contributing

To build it from source or work on it, see [CONTRIBUTING.md](CONTRIBUTING.md).
