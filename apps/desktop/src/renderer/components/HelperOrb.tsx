import { useCallback, useEffect, useRef, useState } from 'react';
import { SparkIcon } from './Icons';

/**
 * Persistent animated orb - the AI helper's entry point.
 *
 * The orb floats near the top-left corner. Clicking it expands a
 * conversation bubble for interacting with the Helper Agent.
 *
 * The orb is always present but never blocks the editor. It can be
 * dragged to reposition, and its position is persisted in localStorage.
 */
export function HelperOrb({
  onOpen,
  onClose,
}: {
  onOpen: () => void;
  onClose: () => void;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [pos, setPos] = useState({ x: 20, y: 100 });
  const orbRef = useRef<HTMLDivElement>(null);

  // Load saved position
  useEffect(() => {
    try {
      const saved = localStorage.getItem('agentic.helper.orb.position');
      if (saved) {
        const parsed = JSON.parse(saved);
        setPos({ x: parsed.x, y: parsed.y });
      }
    } catch {
      // Ignore storage errors
    }
  }, []);

  // Save position on change
  useEffect(() => {
    try {
      localStorage.setItem(
        'agentic.helper.orb.position',
        JSON.stringify(pos),
      );
    } catch {
      // Ignore storage errors
    }
  }, [pos]);

  const handleMouseDown = (e: React.MouseEvent) => {
    e.stopPropagation();
    setIsDragging(true);
  };

  const handleMouseUp = () => {
    setIsDragging(false);
  };

  const handleMouseMove = (e: MouseEvent) => {
    if (!isDragging || !orbRef.current) return;
    const rect = orbRef.current.getBoundingClientRect();
    setPos({
      x: e.clientX - rect.width / 2,
      y: e.clientY - rect.height / 2,
    });
  };

  const handleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isDragging) return;
    setIsOpen(true);
    onOpen();
  };

  const handleClose = (e: React.MouseEvent) => {
    e.stopPropagation();
    setIsOpen(false);
    onClose();
  };

  // Global mouse up/down for drag
  useEffect(() => {
    window.addEventListener('mouseup', handleMouseUp);
    window.addEventListener('mousemove', handleMouseMove);
    return () => {
      window.removeEventListener('mouseup', handleMouseUp);
      window.removeEventListener('mousemove', handleMouseMove);
    };
  }, []);

  return (
    <div
      ref={orbRef}
      className="helper-orb"
      style={{
        left: pos.x,
        top: pos.y,
        transform: isDragging ? 'scale(0.95)' : 'scale(1)',
      }}
      onMouseDown={handleMouseDown}
      onClick={handleClick}
      onMouseEnter={() => undefined}
      onMouseLeave={() => undefined}
    >
      <div className="helper-orb-inner">
        <SparkIcon size={14} />
        <div className="helper-orb-pulse" />
      </div>
      {isOpen && (
        <div className="helper-orb-close" onClick={handleClose}>
          ✕
        </div>
      )}
    </div>
  );
}
