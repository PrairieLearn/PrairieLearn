/* global TomSelect, MathJax */

class PLMultipleChoiceTomSelect extends TomSelect {
  // This class overrides the positionDropdown method to ensure that the dropdown moves up if the space below is too small.
  positionDropdown() {
    super.positionDropdown();

    const controlRect = this.control.getBoundingClientRect();
    const dropdownRect = this.dropdown.getBoundingClientRect();

    if (dropdownRect.bottom > window.innerHeight) {
      const newTop = Math.max(controlRect.top - this.dropdown.offsetHeight, 0) + window.scrollY;
      this.dropdown.style.top = `${newTop}px`;
    }
  }
}

window.PLMultipleChoice = function (uuid) {
  const selectElement = document.getElementById('pl-multiple-choice-select-' + uuid);

  const typesetSelectedItem = (item) => {
    // Scanning the item alone would miss MathJax ignore or process classes on its ancestors.
    const scope = item.closest('.mathjax_ignore, .tex2jax_ignore, .mathjax_process');
    MathJax.typesetPromise([scope ?? item]);
  };

  const select = new PLMultipleChoiceTomSelect(selectElement, {
    plugins: ['no_backspace_delete', 'dropdown_input'],
    allowEmptyOption: true,

    // Append dropdown to body to prevent overflow clipping by parent containers
    dropdownParent: 'body',

    // Search based on the `content` field, which comes from the `data-content`
    // attribute on each option.
    searchField: ['content'],

    // Ensure searches happen immediately.
    refreshThrottle: 0,

    // Mirror default `<select>` behavior, only open on Down/Enter/Space.
    openOnFocus: false,

    // Render items based on the `data-content` attribute.
    render: {
      option: (data) => {
        return `<div>${data.content}</div>`;
      },
      item: (data) => {
        return `<div class="${data.disabled ? 'text-muted' : ''}">${data.content}</div>`;
      },
    },

    onDropdownOpen: (dropdown) => {
      // The first time the dropdown is opened, this event is fired before the
      // options are actually present in the DOM. We'll wait for the next tick
      // to ensure that the options are present.
      setTimeout(async () => {
        await MathJax.typesetPromise([dropdown]);
        select.positionDropdown();
      }, 0);
    },

    onItemAdd: (_value, item) => {
      typesetSelectedItem(item);
    },
  });

  // Tom Select does not emit item_add for the initial selection.
  const selectedItem = select.getItem(select.getValue());
  if (selectedItem) typesetSelectedItem(selectedItem);

  // dropdown_input moves focus to the control, but only the search input inherits aria-label.
  select.focus_node.setAttribute('aria-label', selectElement.getAttribute('aria-label'));

  // Scroll events don't bubble, so capture them to follow any scrolling ancestor
  // without depending on the page layout. Ignore scrolling within the dropdown.
  const repositionDropdown = (event) => {
    if (event.target instanceof Element && event.target.contains(select.control)) {
      select.positionDropdown();
    }
  };
  const stopWatchingScroll = () => {
    document.removeEventListener('scroll', repositionDropdown, true);
  };
  select.on('dropdown_open', () => {
    document.addEventListener('scroll', repositionDropdown, { capture: true });
  });
  select.on('dropdown_close', stopWatchingScroll);
  select.on('destroy', stopWatchingScroll);

  // By default, `tom-select` will set the placeholder as the "active" option,
  // but this means that the active option can't be changed with the up/down keys
  // immediately after opening the dropdown. We'll override this function to
  // ensure that a non-disabled option is always set as the active one.
  const originalSetActiveOption = select.setActiveOption.bind(select);
  select.setActiveOption = (option, scroll = true) => {
    if (option?.getAttribute('aria-disabled') === 'true') {
      option = select.wrapper.querySelector('[data-selectable]');
    }

    originalSetActiveOption(option, scroll);
  };

  // Mirror native `<select>` behavior, open the dropdown on Space or Enter.
  select.control.addEventListener('keydown', (event) => {
    if (event.key === ' ' || event.key === 'Enter') {
      select.open();
      event.preventDefault();
    }
  });

  // Because we set `openOnFocus: false`, we need to manually open the dropdown
  // when the control is clicked.
  select.control.addEventListener('click', () => select.open());
};

window.PLMultipleChoiceClearRadio = function (button) {
  const name = button.dataset.name;
  const form = button.closest('form');
  const radios = form.querySelectorAll(`input[type="radio"][name="${CSS.escape(name)}"]`);
  radios.forEach((radio) => (radio.checked = false));
};
