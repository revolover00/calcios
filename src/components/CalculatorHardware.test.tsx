import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CalculatorHardware } from './CalculatorHardware';
import { createInitialState } from '../core/calculator';
import { scanMathFromImage } from '../core/visionScan';

vi.mock('../core/visionScan', () => ({
  scanMathFromImage: vi.fn(),
}));

const scanMock = vi.mocked(scanMathFromImage);

describe('CalculatorHardware image scanning', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function uploadImage(name = 'problem.png') {
    fireEvent.click(screen.getByTestId('scan-math-btn'));
    fireEvent.click(screen.getByTestId('scan-trigger-upload'));
    fireEvent.change(screen.getByTestId('scan-upload-input'), {
      target: { files: [new File(['fake image'], name, { type: 'image/png' })] },
    });
  }

  it('treats the scanner as a keyboard-accessible dialog and closes it with Escape', async () => {
    render(<CalculatorHardware state={createInitialState()} dispatch={vi.fn()} />);
    const scanButton = screen.getByTestId('scan-math-btn');

    fireEvent.click(scanButton);

    const dialog = screen.getByRole('dialog', { name: 'Math Vision Scanner' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    await waitFor(() => expect(screen.getByTestId('scan-trigger-camera')).toHaveFocus());

    fireEvent.keyDown(window, { key: 'Escape' });

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(scanButton).toHaveFocus();
  });

  it('rejects image formats the server cannot decode before making a scan request', async () => {
    render(<CalculatorHardware state={createInitialState()} dispatch={vi.fn()} />);
    const uploadInput = screen.getByTestId('scan-upload-input');
    expect(uploadInput).toHaveAttribute('accept', 'image/png,image/jpeg,image/webp,image/gif');

    fireEvent.click(screen.getByTestId('scan-math-btn'));
    fireEvent.click(screen.getByTestId('scan-trigger-upload'));
    fireEvent.change(uploadInput, {
      target: { files: [new File(['fake bitmap'], 'problem.bmp', { type: 'image/bmp' })] },
    });

    await waitFor(() => expect(screen.getByTestId('scan-lcd-error')).toHaveTextContent(/PNG, JPEG, WebP, or GIF/i));
    expect(scanMock).not.toHaveBeenCalled();
  });

  it('loads complete structured results directly into their native mode without a review screen', async () => {
    const modeData = { type: 'quad', coefficients: ['1', '-5', '6'] };
    scanMock.mockResolvedValueOnce({
      transcription: 'x squared minus five x plus six equals zero',
      expression: '',
      mode: 'EQN',
      modeData,
    });
    const dispatch = vi.fn();

    render(<CalculatorHardware state={createInitialState()} dispatch={dispatch} />);
    uploadImage('equation.png');

    await waitFor(() => expect(dispatch).toHaveBeenCalledWith({
      type: 'load-scanned-math',
      expression: '',
      mode: 'EQN',
      modeData,
      angle: undefined,
      notice: undefined,
    }));
    expect(screen.queryByTestId('scan-review')).not.toBeInTheDocument();
    expect(screen.queryByTestId('scan-lcd-overlay')).not.toBeInTheDocument();
  });

  it('routes an incomplete recommended scan to the recommended mode instead of COMP review', async () => {
    scanMock.mockResolvedValueOnce({
      transcription: 'x squared minus five x plus six equals zero',
      expression: 'X^(2)-5X+6=0',
      mode: 'COMP',
      recommendedMode: 'EQN',
      modeHintData: { type: 'quad', coefficients: ['1', null, '6'] },
    });
    const dispatch = vi.fn();

    render(<CalculatorHardware state={createInitialState()} dispatch={dispatch} />);
    uploadImage();

    await waitFor(() => expect(dispatch).toHaveBeenCalledWith({
      type: 'load-scanned-math',
      expression: 'X^(2)-5X+6=0',
      mode: 'EQN',
      modeHintData: { type: 'quad', coefficients: ['1', null, '6'] },
      angle: undefined,
      notice: undefined,
    }));
    expect(screen.queryByTestId('scan-review')).not.toBeInTheDocument();
    expect(screen.queryByTestId('scan-lcd-overlay')).not.toBeInTheDocument();
  });

  it('loads equations into COMP as editable expressions without solving automatically', async () => {
    scanMock.mockResolvedValueOnce({
      transcription: '2x plus 5 equals 13',
      expression: '2X+5=13',
      mode: 'COMP',
    });
    const dispatch = vi.fn();

    render(<CalculatorHardware state={createInitialState()} dispatch={dispatch} />);
    uploadImage();

    await waitFor(() => expect(dispatch).toHaveBeenCalledWith({
      type: 'load-scanned-math',
      expression: '2X+5=13',
      mode: 'COMP',
      angle: undefined,
      notice: 'Equation loaded in COMP. Press SHIFT + CALC (SOLVE) when ready; it will not solve automatically.',
    }));
    expect(screen.queryByTestId('scan-review')).not.toBeInTheDocument();
  });
});
