// Focus must not be left inside a menu that is about to be hidden.
function returnFocus(popover, button) {
  if (popover.contains?.(document.activeElement)) button.focus();
}

// The items of a menu itself, not of a submenu nested in it.
function menuItems(menu) {
  const rows = menu.querySelector?.(".model-rows") ?? menu;
  return Array.from(rows.children || []).filter((el) =>
    el.getAttribute?.("role")?.startsWith("menuitem"),
  );
}

function focusMenuItem(menu, which) {
  const items = menuItems(menu);
  const target =
    which === "last"
      ? items[items.length - 1]
      : items.find((el) => el.getAttribute("aria-checked") === "true") || items[0];
  target?.focus?.();
}

function handleMenuKeys(e) {
  const menu = e.target.closest?.('[role="menu"]');
  if (!menu) return;
  const items = menuItems(menu);
  const index = items.indexOf(e.target);
  if (index < 0) return;
  const nextIndex = {
    ArrowDown: index + 1,
    ArrowUp: index - 1,
    Home: 0,
    End: items.length - 1,
  }[e.key];
  if (nextIndex === undefined) return;
  e.preventDefault();
  items[(nextIndex + items.length) % items.length].focus();
}

function wirePickerKeys() {
  const pickers = [
    { popover: els.modelPopover, button: els.modelPickerBtn, close: closePicker },
    { popover: els.permPopover, button: els.permPickerBtn, close: closePermPicker },
  ];
  for (const { popover, button, close } of pickers) {
    popover.addEventListener("keydown", (e) => {
      // Focus returns to the button first, so Tab moves on from there.
      if (e.key === "Tab") close();
      else handleMenuKeys(e);
    });
    button.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      if (button.getAttribute("aria-expanded") !== "true") button.click();
      focusMenuItem(popover, e.key === "ArrowUp" ? "last" : "checked");
    });
  }
}

const popoverHeader = (title) =>
  `<div class="popover-header" aria-hidden="true"><span>${title}</span></div>`;

function markMenuItem(row, checked) {
  row.setAttribute("role", "menuitemradio");
  row.setAttribute("aria-checked", checked ? "true" : "false");
  row.setAttribute("tabindex", "-1");
}
