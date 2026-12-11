import * as THREE from 'three';

/** Pointer events that release a bound touch button (bound and unbound as one set). */
const TOUCH_RELEASE_EVENTS = ['pointerup', 'pointercancel', 'lostpointercapture'] as const;

type PointerState = {
  active: boolean;
  id: number | null;
  centerX: number;
  centerY: number;
  radius: number;
};

/** Keys that hold the handbrake / dive: S (primary) and Space (kept as an alias). */
const DASH_KEYS: ReadonlySet<string> = new Set(['KeyS', 'Space']);

export class InputController {
  private readonly keys = new Set<string>();
  private readonly pointer = new THREE.Vector2();
  private readonly keyVector = new THREE.Vector2();
  private readonly pointerState: PointerState = {
    active: false,
    id: null,
    centerX: 0,
    centerY: 0,
    radius: 1,
  };

  private dashDown = false;
  /** Key codes pressed since the last frame — drives rising edges (jump). */
  private readonly pressEdges = new Set<string>();
  /** Cleanup callbacks for touch buttons bound with bindTouchKey. */
  private readonly touchUnbinders: (() => void)[] = [];

  // S (or Space) is the handbrake / dive ("dash" in the template's naming).
  // W and Shift are jump and must NOT also drive dashDown, or every jump
  // would pull the handbrake. Driving is on the arrow keys only, since A/D
  // throw and W/S fly and slide.
  private readonly onKeyDown = (event: KeyboardEvent) => {
    // Ignore OS key-repeat so a held key yields exactly one press edge.
    if (!event.repeat) this.pressEdges.add(event.code);
    this.keys.add(event.code);
    if (DASH_KEYS.has(event.code)) {
      this.dashDown = true;
    }
  };

  private readonly onKeyUp = (event: KeyboardEvent) => {
    this.keys.delete(event.code);
    if (DASH_KEYS.has(event.code)) {
      // Still held if the other slide key is down.
      this.dashDown = [...DASH_KEYS].some((code) => this.keys.has(code));
    }
  };

  private readonly onStickDown = (event: PointerEvent) => {
    event.preventDefault();
    const rect = this.stick.getBoundingClientRect();
    this.pointerState.active = true;
    this.pointerState.id = event.pointerId;
    this.pointerState.centerX = rect.left + rect.width / 2;
    this.pointerState.centerY = rect.top + rect.height / 2;
    this.pointerState.radius = rect.width * 0.42;
    try {
      this.stick.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic test events do not always have a capturable pointer id.
    }
    this.updatePointer(event.clientX, event.clientY);
  };

  private readonly onStickMove = (event: PointerEvent) => {
    if (!this.pointerState.active || event.pointerId !== this.pointerState.id) return;
    event.preventDefault();
    this.updatePointer(event.clientX, event.clientY);
  };

  private readonly onStickUp = (event: PointerEvent) => {
    if (event.pointerId !== this.pointerState.id) return;
    event.preventDefault();
    this.pointerState.active = false;
    this.pointerState.id = null;
    this.pointer.set(0, 0);
    this.updateKnob();
  };

  private readonly onBlur = () => {
    this.keys.clear();
    this.dashDown = false;
  };

  private readonly onDashDown = (event: PointerEvent) => {
    event.preventDefault();
    this.dashDown = true;
  };

  private readonly onDashUp = (event: PointerEvent) => {
    event.preventDefault();
    this.dashDown = false;
  };

  constructor(
    private readonly stick: HTMLElement,
    private readonly knob: HTMLElement,
    private readonly dashButton: HTMLElement,
  ) {
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    this.stick.addEventListener('pointerdown', this.onStickDown);
    this.stick.addEventListener('pointermove', this.onStickMove);
    this.stick.addEventListener('pointerup', this.onStickUp);
    this.stick.addEventListener('pointercancel', this.onStickUp);
    this.dashButton.addEventListener('pointerdown', this.onDashDown);
    this.dashButton.addEventListener('pointerup', this.onDashUp);
    this.dashButton.addEventListener('pointercancel', this.onDashUp);
    this.dashButton.addEventListener('pointerleave', this.onDashUp);
    // Releasing every key on window blur stops controls sticking down after
    // alt-tab or a system dialog (a classic 'drives forever' bug).
    window.addEventListener('blur', this.onBlur);
  }

  readMovement(target: THREE.Vector2): THREE.Vector2 {
    this.keyVector.set(0, 0);
    if (this.keys.has('ArrowLeft')) this.keyVector.x -= 1;
    if (this.keys.has('ArrowRight')) this.keyVector.x += 1;
    if (this.keys.has('ArrowUp')) this.keyVector.y -= 1;
    if (this.keys.has('ArrowDown')) this.keyVector.y += 1;

    target.copy(this.keyVector).add(this.pointer);
    if (target.lengthSq() > 1) target.normalize();
    return target;
  }

  isDashHeld(): boolean {
    return this.dashDown;
  }

  /**
   * Binds an on-screen touch button to a keyboard code, so touch emits the
   * same intents as the keyboard (press edge on down, held until up/cancel).
   * Pointer capture plus cancel/leave/lostpointercapture handling keeps a
   * button from sticking down (threejs-game-ui-designer touch rules).
   *
   * @param button - The touch control element.
   * @param code - The `KeyboardEvent.code` it stands in for (e.g. 'KeyJ').
   */
  bindTouchKey(button: HTMLElement, code: string): void {
    const down = (event: PointerEvent): void => {
      event.preventDefault();
      try {
        button.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic test events do not always have a capturable pointer id.
      }
      if (!this.keys.has(code)) this.pressEdges.add(code);
      this.keys.add(code);
      button.classList.add('pressed');
    };
    const up = (event: PointerEvent): void => {
      event.preventDefault();
      this.keys.delete(code);
      button.classList.remove('pressed');
    };
    button.addEventListener('pointerdown', down);
    for (const type of TOUCH_RELEASE_EVENTS) button.addEventListener(type, up);
    this.touchUnbinders.push(() => {
      button.removeEventListener('pointerdown', down);
      for (const type of TOUCH_RELEASE_EVENTS) button.removeEventListener(type, up);
    });
  }

  /** Whether a key (by `KeyboardEvent.code`) is currently held down. */
  isKeyHeld(code: string): boolean {
    return this.keys.has(code);
  }

  /**
   * Consumes a rising key edge: returns true exactly once per physical press,
   * no matter how briefly it was held. Used for one-shot actions (jump).
   */
  consumePress(code: string): boolean {
    if (!this.pressEdges.has(code)) return false;
    this.pressEdges.delete(code);
    return true;
  }

  /** Clears unconsumed press edges; call once per frame after reading input. */
  endFrame(): void {
    this.pressEdges.clear();
  }

  dispose(): void {
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    this.stick.removeEventListener('pointerdown', this.onStickDown);
    this.stick.removeEventListener('pointermove', this.onStickMove);
    this.stick.removeEventListener('pointerup', this.onStickUp);
    this.stick.removeEventListener('pointercancel', this.onStickUp);
    this.dashButton.removeEventListener('pointerdown', this.onDashDown);
    this.dashButton.removeEventListener('pointerup', this.onDashUp);
    this.dashButton.removeEventListener('pointercancel', this.onDashUp);
    this.dashButton.removeEventListener('pointerleave', this.onDashUp);
    for (const unbind of this.touchUnbinders) unbind();
    this.touchUnbinders.length = 0;
    window.removeEventListener('blur', this.onBlur);
  }

  private updatePointer(clientX: number, clientY: number): void {
    const dx = clientX - this.pointerState.centerX;
    const dy = clientY - this.pointerState.centerY;
    this.pointer.set(dx / this.pointerState.radius, dy / this.pointerState.radius);
    if (this.pointer.lengthSq() > 1) this.pointer.normalize();
    this.updateKnob();
  }

  private updateKnob(): void {
    const distance = 38;
    this.knob.style.transform = `translate(calc(-50% + ${this.pointer.x * distance}px), calc(-50% + ${this.pointer.y * distance}px))`;
  }
}
